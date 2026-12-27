import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { api, formatTime } from "../api";
import { BloraAvatar } from "../components/BloraAvatar";
import { ParseActivity } from "../components/ParseActivity";
import { HandwritingPad } from "../components/practice/HandwritingPad";
import type { InkAnswer } from "../components/practice/types";
import { useConfirm } from "../components/ui";
import { prepareImageForStage } from "../components/CaptureReview";
import {
  IconAdd,
  IconCamera,
  IconClose,
  IconDocumentText,
  IconEssay,
  IconFiles,
  IconKeyboard,
  IconPen,
  IconTrash,
  IconUpload,
  IconWarning,
} from "../icons";
import {
  essayLengthHint,
  type EssayRubric,
  type EssaySessionSummary,
} from "../components/essay-shared";

function kindBadgeLabel(kind: string, maxScore?: number): string {
  if (kind === "chinese_gaokao") return `语文 ${maxScore ?? 60} 分`;
  if (kind === "english_practical") return `应用文 ${maxScore ?? 15} 分`;
  if (kind === "english_continuation") return `续写 ${maxScore ?? 25} 分`;
  return `自定义 ${maxScore ? maxScore + " 分" : "细则"}`;
}

export function EssaysPage() {
  const navigate = useNavigate();
  const confirm = useConfirm();
  const [sessions, setSessions] = useState<EssaySessionSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [rubricsOpen, setRubricsOpen] = useState(false);

  const load = useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    try {
      const r = await api<{ sessions: EssaySessionSummary[] }>("/api/essay-sessions");
      setSessions(r.sessions);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "加载失败");
    } finally {
      if (!silent) setLoading(false);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  const hasActive = sessions.some((s) => s.activeStatus === "transcribing" || s.activeStatus === "reviewing");
  useEffect(() => {
    if (!hasActive) return;
    const t = window.setInterval(() => { void load(true); }, 4000);
    return () => window.clearInterval(t);
  }, [hasActive, load]);

  const removeSession = async (s: EssaySessionSummary) => {
    const ok = await confirm({
      title: "删除作文档案",
      message: `确定删除《${s.title}》及其全部批改版本吗？已加入错题本的相关条目也会一并移除。`,
      confirmText: "删除",
      danger: true,
    });
    if (!ok) return;
    try {
      await api(`/api/essay-sessions/${s.id}`, { method: "DELETE" });
      void load(true);
    } catch (e) {
      setError(e instanceof Error ? e.message : "删除失败");
    }
  };

  const quickCards = [
    { mode: "photo", Icon: IconCamera, title: "拍照批改纸质作文", desc: "拍作业纸/试卷作文，先核对转写文字，再按高考标准逐句圈画批注", tag: "推荐" },
    { mode: "ink", Icon: IconPen, title: "手写笔在线写", desc: "用手写笔或触控直接写草稿，转写确认后交给 Blora 精细批改", tag: "手写原稿" },
    { mode: "text", Icon: IconKeyboard, title: "打字 / 粘贴作文", desc: "直接输入或粘贴电子稿，无需转写核对，立即进入评分与旁批", tag: "最快速" },
    { mode: "doc", Icon: IconFiles, title: "导入文档", desc: "支持 .docx / .txt / .md 文件提取正文，核对确认后批改", tag: "文档" },
  ];

  return (
    <div className="essays-page">
      <div className="page-head row between" style={{ alignItems: "flex-end", flexWrap: "wrap", gap: 12 }}>
        <div>
          <div className="eyebrow">Essays</div>
          <h1>作文批改</h1>
          <p>按高考评分细则定档给分、在原文上圈画批注，改后提交复评对比每一条建议是否改到位。</p>
        </div>
        <div className="row" style={{ gap: 8 }}>
          <button className="btn" onClick={() => setRubricsOpen(true)}><IconDocumentText width={16} height={16} />评分细则管理</button>
          <Link to="/essays/new" className="btn primary"><IconAdd width={16} height={16} />新建作文批改</Link>
        </div>
      </div>

      <div className="essay-quick-grid">
        {quickCards.map((q) => (
          <button key={q.mode} className="card essay-quick-card" onClick={() => navigate(`/essays/new?mode=${q.mode}`)}>
            <div className="row between">
              <span className="essay-quick-icon"><q.Icon width={22} height={22} /></span>
              <span className="pill">{q.tag}</span>
            </div>
            <strong style={{ fontSize: 15, marginTop: 12 }}>{q.title}</strong>
            <p className="small muted" style={{ marginTop: 6, lineHeight: 1.6 }}>{q.desc}</p>
          </button>
        ))}
      </div>

      {error && <div className="card row" style={{ gap: 8, color: "var(--danger)" }}><IconWarning />{error}</div>}

      <div className="row between" style={{ margin: "22px 0 12px" }}>
        <h2 style={{ fontSize: 16, fontWeight: 650 }}>作文档案</h2>
        <span className="small muted">共 {sessions.length} 篇 · 独立档案不影响做题正确率</span>
      </div>

      {loading ? (
        <div className="card muted" style={{ textAlign: "center", padding: 40 }}>正在读取作文档案…</div>
      ) : sessions.length === 0 ? (
        <div className="card" style={{ textAlign: "center", padding: "44px 20px" }}>
          <BloraAvatar size={46} />
          <h3 style={{ marginTop: 12, fontSize: 16 }}>还没有批改过作文</h3>
          <p className="muted small" style={{ marginTop: 8 }}>选择上方任意一种方式提交第一篇作文，或让 Blora Agent 直接帮你批改。</p>
          <Link to="/essays/new" className="btn primary" style={{ marginTop: 18 }}><IconAdd width={16} height={16} />提交第一篇作文</Link>
        </div>
      ) : (
        <div className="essay-list">
          {sessions.map((s) => {
            const busy = s.activeStatus === "transcribing" || s.activeStatus === "reviewing";
            return (
              <div key={s.id} className="card essay-card" onClick={() => navigate(`/essays/${s.id}`)} style={{ cursor: "pointer" }}>
                <div className="row between" style={{ gap: 12, flexWrap: "wrap" }}>
                  <div style={{ minWidth: 0 }}>
                    <div className="row" style={{ gap: 8, flexWrap: "wrap", alignItems: "center" }}>
                      <span className="essay-card-icon"><IconEssay width={17} height={17} /></span>
                      <strong style={{ fontSize: 15 }}>{s.title}</strong>
                      {s.subject && <span className="pill">{s.subject}</span>}
                      <span className="pill">{kindBadgeLabel(s.essayKind, s.maxScore)}</span>
                    </div>
                    <div className="small muted row" style={{ gap: 12, marginTop: 8, flexWrap: "wrap" }}>
                      <span>共 {s.versionCount} 个版本</span>
                      <span>更新于 {formatTime(s.updatedAt)}</span>
                    </div>
                  </div>
                  <div className="row" style={{ gap: 12, alignItems: "center" }}>
                    {busy ? (
                      <div style={{ minWidth: 240 }}><ParseActivity status="parsing" activity={s.activity || "Blora 正在处理作文…"} variant="inline" /></div>
                    ) : s.activeStatus === "draft" ? (
                      <span className="pill essay-warn-pill">待核对原文</span>
                    ) : s.latestReadyScore !== null ? (
                      <div className="row" style={{ gap: 10, alignItems: "baseline" }}>
                        <div className="essay-score-text">{s.latestReadyScore}<span className="small muted" style={{ fontWeight: 500 }}> / {s.latestReadyMaxScore ?? s.maxScore}</span></div>
                        {s.latestBand && <span className="pill">{s.latestBand}</span>}
                        {s.delta !== null && (
                          <span className={`pill ${s.delta > 0 ? "essay-up-pill" : s.delta < 0 ? "essay-down-pill" : ""}`}>
                            {s.delta > 0 ? `较上版 +${s.delta}` : `较上版 ${s.delta}`} 分
                          </span>
                        )}
                      </div>
                    ) : (
                      <span className="small muted">查看详情</span>
                    )}
                    <button
                      className="icon-btn"
                      title="删除档案"
                      aria-label={`删除《${s.title}》`}
                      onClick={(e) => { e.stopPropagation(); void removeSession(s); }}
                    >
                      <IconTrash width={16} height={16} />
                    </button>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {rubricsOpen && <RubricManagerModal onClose={() => setRubricsOpen(false)} />}
    </div>
  );
}

function RubricManagerModal({ onClose }: { onClose: () => void }) {
  const confirm = useConfirm();
  const [builtins, setBuiltins] = useState<EssayRubric[]>([]);
  const [custom, setCustom] = useState<EssayRubric[]>([]);
  const [editing, setEditing] = useState<Partial<EssayRubric> | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    const r = await api<{ builtins: EssayRubric[]; custom: EssayRubric[] }>("/api/essay-rubrics");
    setBuiltins(r.builtins);
    setCustom(r.custom);
  }, []);
  useEffect(() => { void load(); }, [load]);

  const startNew = () => setEditing({
    label: "", subject: "语文", defaultMaxScore: 50, defaultTargetWordCount: 800, wordUnit: "字",
    dimensions: [{ key: "dim_0", label: "内容立意", maxScore: 20 }, { key: "dim_1", label: "语言表达", maxScore: 20 }, { key: "dim_2", label: "结构发展", maxScore: 10 }],
    promptText: "",
  });

  const save = async () => {
    if (!editing) return;
    setSaving(true);
    setError(null);
    try {
      if (editing.id) {
        await api(`/api/essay-rubrics/custom/${editing.id}`, { method: "PUT", body: JSON.stringify(editing) });
      } else {
        await api("/api/essay-rubrics/custom", { method: "POST", body: JSON.stringify(editing) });
      }
      setEditing(null);
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : "保存失败");
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="essay-modal-backdrop" onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="essay-modal glass" role="dialog" aria-label="评分细则管理">
        <div className="row between" style={{ marginBottom: 16 }}>
          <h2 style={{ fontSize: 18 }}>评分细则模板</h2>
          <button className="icon-btn" onClick={onClose} aria-label="关闭"><IconClose /></button>
        </div>
        <div className="essay-modal-body">
          <div className="row between" style={{ marginBottom: 10 }}>
            <strong style={{ fontSize: 14 }}>内置高考细则（可查看全文）</strong>
            <button className="btn primary" style={{ height: 32, fontSize: 12.5 }} onClick={startNew}><IconAdd width={14} height={14} />新建自定义细则</button>
          </div>
          <div className="stack" style={{ gap: 10 }}>
            {builtins.map((b) => (
              <details key={b.id} className="essay-rubric-details">
                <summary>
                  <strong>{b.label}</strong>
                  <span className="muted small">满分 {b.defaultMaxScore} 分 · 默认 {b.defaultTargetWordCount} {b.wordUnit}</span>
                </summary>
                <div style={{ padding: "10px 4px 2px" }}>
                  <div className="row" style={{ gap: 6, flexWrap: "wrap", marginBottom: 10 }}>
                    {b.dimensions.map((d) => <span key={d.key} className="pill">{d.label} {d.maxScore} 分</span>)}
                  </div>
                  <pre className="essay-rubric-pre">{b.promptText}</pre>
                </div>
              </details>
            ))}
          </div>

          <h3 style={{ fontSize: 14, margin: "20px 0 10px" }}>我的自定义细则</h3>
          {custom.length === 0 && <p className="small muted">还没有自定义细则。你可以把学校月考评分标准或满分分值保存为模板反复使用。</p>}
          <div className="stack" style={{ gap: 8 }}>
            {custom.map((c) => (
              <div key={c.id} className="card row between" style={{ padding: "12px 14px" }}>
                <div>
                  <strong style={{ fontSize: 13.5 }}>{c.label}</strong>
                  <div className="small muted" style={{ marginTop: 4 }}>满分 {c.defaultMaxScore} 分 · {c.dimensions.length ? c.dimensions.map((d) => `${d.label} ${d.maxScore}`).join(" / ") : "自由维度"}</div>
                </div>
                <div className="row" style={{ gap: 6 }}>
                  <button className="btn ghost" style={{ height: 30, fontSize: 12 }} onClick={() => setEditing({ ...c, dimensions: c.dimensions.map((d) => ({ ...d })) })}>编辑</button>
                  <button
                    className="btn ghost"
                    style={{ height: 30, fontSize: 12, color: "var(--danger)" }}
                    onClick={async () => {
                      const ok = await confirm({ title: "删除自定义细则", message: `删除《${c.label}》？已批改的历史作文不受影响。`, confirmText: "删除", danger: true });
                      if (!ok) return;
                      await api(`/api/essay-rubrics/custom/${c.id}`, { method: "DELETE" });
                      await load();
                    }}
                  >删除</button>
                </div>
              </div>
            ))}
          </div>

          {editing && (
            <div className="card" style={{ marginTop: 18, background: "var(--field)" }}>
              <div className="row between" style={{ marginBottom: 12 }}>
                <strong style={{ fontSize: 14 }}>{editing.id ? "编辑自定义细则" : "新建自定义细则"}</strong>
                <button className="btn ghost" style={{ height: 26, fontSize: 12 }} onClick={() => setEditing(null)}>取消</button>
              </div>
              <div className="essay-form-grid">
                <div className="field"><label>细则名称</label><input value={editing.label ?? ""} onChange={(e) => setEditing({ ...editing, label: e.target.value })} placeholder="如：高二年级 11 月月考 50 分细则" /></div>
                <div className="field"><label>科目</label><input value={editing.subject ?? ""} onChange={(e) => setEditing({ ...editing, subject: e.target.value })} /></div>
                <div className="field"><label>满分分值</label><input type="number" min={1} max={200} value={editing.defaultMaxScore ?? 60} onChange={(e) => setEditing({ ...editing, defaultMaxScore: Number(e.target.value) })} /></div>
                <div className="field"><label>期望字数 / 词数</label><input type="number" min={0} value={editing.defaultTargetWordCount ?? 800} onChange={(e) => setEditing({ ...editing, defaultTargetWordCount: Number(e.target.value) })} /></div>
                <div className="field">
                  <label>字数统计单位</label>
                  <select value={editing.wordUnit ?? "字"} onChange={(e) => setEditing({ ...editing, wordUnit: e.target.value as "字" | "词" })}>
                    <option value="字">字（中文）</option>
                    <option value="词">词（英文）</option>
                  </select>
                </div>
              </div>

              <label style={{ fontSize: 12.5, fontWeight: 600, marginTop: 12, display: "block", color: "var(--text-2)" }}>维度分值配比（可选，填写后小分严格按这些维度给）</label>
              <div className="stack" style={{ gap: 6, marginTop: 6 }}>
                {(editing.dimensions ?? []).map((d, i) => (
                  <div key={i} className="row" style={{ gap: 6 }}>
                    <input
                      style={{ flex: 1, height: 34, borderRadius: 8, border: "1px solid var(--line)", padding: "0 10px", background: "var(--sheet)" }}
                      value={d.label}
                      placeholder={`维度 ${i + 1} 名称`}
                      onChange={(e) => {
                        const dims = (editing.dimensions ?? []).map((x, j) => (j === i ? { ...x, label: e.target.value } : x));
                        setEditing({ ...editing, dimensions: dims });
                      }}
                    />
                    <input
                      type="number"
                      style={{ width: 88, height: 34, borderRadius: 8, border: "1px solid var(--line)", padding: "0 10px", background: "var(--sheet)" }}
                      value={d.maxScore}
                      onChange={(e) => {
                        const dims = (editing.dimensions ?? []).map((x, j) => (j === i ? { ...x, maxScore: Number(e.target.value) } : x));
                        setEditing({ ...editing, dimensions: dims });
                      }}
                    />
                    <button className="icon-btn" onClick={() => setEditing({ ...editing, dimensions: (editing.dimensions ?? []).filter((_, j) => j !== i) })} aria-label="删除维度"><IconClose width={14} height={14} /></button>
                  </div>
                ))}
                <button className="btn ghost" style={{ height: 28, fontSize: 12, alignSelf: "flex-start" }} onClick={() => setEditing({ ...editing, dimensions: [...(editing.dimensions ?? []), { key: `dim_${Date.now()}`, label: "", maxScore: 10 }] })}>
                  <IconAdd width={13} height={13} />添加维度
                </button>
              </div>

              <div className="field" style={{ marginTop: 12 }}>
                <label>评分细则全文（直接粘贴学校评分标准、档次说明与扣分规则）</label>
                <textarea rows={7} value={editing.promptText ?? ""} onChange={(e) => setEditing({ ...editing, promptText: e.target.value })} placeholder="粘贴细则全文，或按自己的标准描述各档分数区间、扣分项与特别要求…" />
              </div>
              {error && <p className="small" style={{ color: "var(--danger)", marginTop: 8 }}>{error}</p>}
              <div className="row" style={{ justifyContent: "flex-end", marginTop: 12, gap: 8 }}>
                <button className="btn" onClick={() => setEditing(null)}>取消</button>
                <button className="btn primary" disabled={saving} onClick={() => void save()}>{saving ? "保存中…" : "保存细则"}</button>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

export function EssayCreatePage() {
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const initialMode = (["photo", "ink", "text", "doc"] as const).find((m) => m === searchParams.get("mode")) ?? "photo";
  const questionId = searchParams.get("questionId") || "";

  const [mode, setMode] = useState<"photo" | "ink" | "text" | "doc">(initialMode);
  const [builtins, setBuiltins] = useState<EssayRubric[]>([]);
  const [custom, setCustom] = useState<EssayRubric[]>([]);
  const [rubricId, setRubricId] = useState(searchParams.get("rubricId") || "chinese_gaokao");
  const [maxScore, setMaxScore] = useState<number>(60);
  const [targetWordCount, setTargetWordCount] = useState<number>(800);
  const [rubricText, setRubricText] = useState("");
  const [showRubricText, setShowRubricText] = useState(false);
  const [title, setTitle] = useState("");
  const [subject, setSubject] = useState("");
  const [promptMaterial, setPromptMaterial] = useState("");
  const [promptRequirements, setPromptRequirements] = useState("");
  const [text, setText] = useState("");
  const [ink, setInk] = useState<InkAnswer | null>(null);
  const [photos, setPhotos] = useState<Array<{ file: File; url: string }>>([]);
  const [docFile, setDocFile] = useState<File | null>(null);
  const [prefilledQuestion, setPrefilledQuestion] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const cameraRef = useRef<HTMLInputElement>(null);
  const galleryRef = useRef<HTMLInputElement>(null);
  const docRef = useRef<HTMLInputElement>(null);

  const allRubrics = useMemo(() => [...builtins, ...custom], [builtins, custom]);
  const selectedRubric = useMemo(() => allRubrics.find((r) => r.id === rubricId) ?? allRubrics[0], [allRubrics, rubricId]);
  const isEnglish = selectedRubric?.wordUnit === "词";

  const applyRubric = useCallback((r: EssayRubric) => {
    setRubricId(r.id);
    setMaxScore(r.defaultMaxScore);
    setTargetWordCount(r.defaultTargetWordCount);
    setRubricText(r.promptText);
    if (r.subject) setSubject((prev) => prev || r.subject);
  }, []);

  useEffect(() => {
    void api<{ builtins: EssayRubric[]; custom: EssayRubric[] }>("/api/essay-rubrics").then((r) => {
      setBuiltins(r.builtins);
      setCustom(r.custom);
      const all = [...r.builtins, ...r.custom];
      const sel = all.find((x) => x.id === rubricId) ?? r.builtins[0];
      if (sel) applyRubric(sel);
    }).catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!questionId) return;
    void api<{ stem: string; material: string; promptMaterial: string; promptRequirements: string; subject: string }>(`/api/essay-question-prefill/${questionId}`)
      .then((q) => {
        setPromptMaterial(q.promptMaterial || "");
        setPromptRequirements(q.promptRequirements || "");
        setPrefilledQuestion(q.material ? `${q.stem.slice(0, 60)}…` : `${q.stem.slice(0, 80)}${q.stem.length > 80 ? "…" : ""}`);
        if (q.subject && String(q.subject).includes("英语")) {
          setRubricId("english_practical");
          setSubject("英语");
          if (builtins[1]) applyRubric(builtins[1]);
        } else if (q.subject) {
          setSubject(String(q.subject));
        }
      })
      .catch((e) => setError(e instanceof Error ? e.message : "读取题库作文题失败"));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [questionId, builtins.length]);

  useEffect(() => {
    return () => { photos.forEach((p) => URL.revokeObjectURL(p.url)); };
  }, [photos]);

  const [preparingPhotos, setPreparingPhotos] = useState(false);
  const addPhotos = async (list: File[] | FileList | null) => {
    const items = list ? Array.from(list) : [];
    if (!items.length) return;
    setPreparingPhotos(true);
    try {
      for (const raw of items) {
        if (!raw.type.startsWith("image/") && !/\.(jpe?g|png|webp|hei[cf])$/i.test(raw.name)) continue;
        const f = await prepareImageForStage(raw);
        setPhotos((prev) => (prev.length >= 10 ? prev : [...prev, { file: f, url: URL.createObjectURL(f) }]));
      }
    } finally {
      setPreparingPhotos(false);
    }
  };

  const submit = async () => {
    setError(null);
    const meta: Record<string, unknown> = {
      rubricId: selectedRubric?.id ?? "chinese_gaokao",
      essayKind: selectedRubric?.kind ?? "chinese_gaokao",
      maxScore: Number(maxScore) || (selectedRubric?.defaultMaxScore ?? 60),
      customTargetWordCount: targetWordCount,
      rubricText: rubricText || selectedRubric?.promptText,
      title: title.trim(),
      subject: subject.trim(),
      promptMaterial: promptMaterial.trim(),
      promptRequirements: promptRequirements.trim(),
      questionId: questionId || undefined,
    };
    try {
      setSubmitting(true);
      let res: { sessionId: string };
      if (mode === "photo") {
        if (preparingPhotos) { setError("照片正在处理，请稍等一两秒"); setSubmitting(false); return; }
        if (!photos.length) { setError("请至少选择或拍摄一张作文纸照片"); setSubmitting(false); return; }
        const fd = new FormData();
        fd.append("meta", JSON.stringify(meta));
        for (const p of photos) fd.append("files", p.file, p.file.name);
        res = await api<{ sessionId: string }>("/api/essay-sessions", { method: "POST", body: fd });
      } else if (mode === "ink") {
        if (!ink || (!ink.strokes?.length && !ink.text?.trim())) { setError("请先在手写板中书写作文，或使用键盘补充区输入"); setSubmitting(false); return; }
        res = await api<{ sessionId: string }>("/api/essay-sessions", {
          method: "POST",
          body: JSON.stringify({ ...meta, sourceType: "ink", ink }),
        });
      } else if (mode === "doc") {
        if (!docFile) { setError("请选择要导入的作文文档"); setSubmitting(false); return; }
        const fd = new FormData();
        fd.append("meta", JSON.stringify(meta));
        fd.append("file", docFile, docFile.name);
        res = await api<{ sessionId: string }>("/api/essay-sessions", { method: "POST", body: fd });
      } else {
        if (!text.trim()) { setError("请填写作文正文"); setSubmitting(false); return; }
        res = await api<{ sessionId: string }>("/api/essay-sessions", {
          method: "POST",
          body: JSON.stringify({ ...meta, text: text.trim() }),
        });
      }
      navigate(`/essays/${res.sessionId}`);
    } catch (e) {
      setError(e instanceof Error ? e.message : "提交失败");
      setSubmitting(false);
    }
  };

  const modeTabs: Array<{ key: typeof mode; label: string; Icon: typeof IconCamera }> = [
    { key: "photo", label: "拍照转写", Icon: IconCamera },
    { key: "ink", label: "手写笔作答", Icon: IconPen },
    { key: "text", label: "打字 / 粘贴", Icon: IconKeyboard },
    { key: "doc", label: "文档导入", Icon: IconFiles },
  ];

  return (
    <div className="essays-new-page">
      <div className="page-head">
        <Link to="/essays" className="small muted" style={{ textDecoration: "none" }}>返回作文列表</Link>
        <div className="eyebrow" style={{ marginTop: 8 }}>New Essay Review</div>
        <h1>新建作文批改</h1>
        <p>先选好评分细则并填入作文题目要求（审题立意与漏要点核对都依赖它），再提交你的作文。</p>
      </div>

      {questionId && (
        <div className="card essay-linked-banner">
          <div className="row" style={{ gap: 8, alignItems: "center" }}><IconEssay width={17} height={17} /><strong>已关联题库作文题，自动预填材料与要求</strong></div>
          {prefilledQuestion && <p className="small muted" style={{ marginTop: 6 }}>{prefilledQuestion}</p>}
          <p className="small muted" style={{ marginTop: 4 }}>本次精细批改独立建档，不会改动题库里的作答记录或正确率统计。</p>
        </div>
      )}

      <div className="card" style={{ marginTop: 16 }}>
        <h3 style={{ fontSize: 15, marginBottom: 12 }}>评分标准</h3>
        <div className="essay-rubric-pills">
          {allRubrics.map((r) => (
            <button
              key={r.id}
              type="button"
              className={`essay-rubric-pill${selectedRubric?.id === r.id ? " is-active" : ""}`}
              onClick={() => applyRubric(r)}
            >
              {r.label}
            </button>
          ))}
        </div>
        <div className="essay-form-grid" style={{ marginTop: 14 }}>
          <div className="field">
            <label>满分分值</label>
            <input type="number" min={1} max={200} value={maxScore} onChange={(e) => setMaxScore(Number(e.target.value))} />
          </div>
          <div className="field">
            <label>要求字数 / 词数（0 表示不设底线）</label>
            <input type="number" min={0} value={targetWordCount} onChange={(e) => setTargetWordCount(Number(e.target.value))} />
          </div>
          <div className="field">
            <label>科目</label>
            <input value={subject} onChange={(e) => setSubject(e.target.value)} placeholder={isEnglish ? "英语" : "语文"} />
          </div>
          <div className="field">
            <label>档案标题（不填则批改后自动拟定）</label>
            <input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="如：11 月月考大作文" />
          </div>
        </div>
        <button type="button" className="btn ghost" style={{ marginTop: 10, fontSize: 12.5, paddingLeft: 0 }} onClick={() => setShowRubricText((v) => !v)}>
          <IconDocumentText width={15} height={15} />{showRubricText ? "收起细则全文编辑" : "查看或微调本次评分细则全文"}
        </button>
        {showRubricText && (
          <div className="field" style={{ marginTop: 6 }}>
            <textarea rows={9} value={rubricText} onChange={(e) => setRubricText(e.target.value)} />
          </div>
        )}

        <div className="essay-form-grid" style={{ marginTop: 10, gridTemplateColumns: "1fr" }}>
          <div className="field">
            <label>作文题目材料 / 导语（材料作文必填，英语续写请粘贴原文或前两段开头语）</label>
            <textarea rows={4} value={promptMaterial} onChange={(e) => setPromptMaterial(e.target.value)} placeholder="粘贴试卷上的作文材料原文；也可以连同题目纸一起拍照上传" />
          </div>
          <div className="field">
            <label>写作要求（文体、标题要求、词数要求、应用文要点或续写段落开头语）</label>
            <textarea rows={3} value={promptRequirements} onChange={(e) => setPromptRequirements(e.target.value)} placeholder="如：选准角度，确定立意，明确文体，自拟标题；不要套作，不得抄袭；不少于800字。" />
          </div>
        </div>
      </div>

      <div className="card" style={{ marginTop: 16 }}>
        <div className="essay-mode-tabs">
          {modeTabs.map((t) => (
            <button key={t.key} type="button" className={`essay-mode-tab${mode === t.key ? " is-active" : ""}`} onClick={() => setMode(t.key)}>
              <t.Icon width={17} height={17} />{t.label}
            </button>
          ))}
        </div>

        {mode === "photo" && (
          <div style={{ marginTop: 16 }}>
            <p className="small muted" style={{ lineHeight: 1.65 }}>
              上传最多 10 张作文纸照片。Blora 只转写你本人写的正文（自动忽略老师已有红笔批语和格子线），转写完先让你核对文字，确认后才评分——避免把转写误认当成你的错别字扣分。
            </p>
            <div className="row" style={{ gap: 10, marginTop: 12, flexWrap: "wrap" }}>
              <button type="button" className="btn primary" onClick={() => cameraRef.current?.click()}><IconCamera width={16} height={16} />直接拍照</button>
              <button type="button" className="btn" onClick={() => galleryRef.current?.click()}><IconUpload width={16} height={16} />从相册选择</button>
              <input ref={cameraRef} type="file" accept="image/*" capture="environment" style={{ display: "none" }} onChange={(e) => { const files = Array.from(e.target.files ?? []); e.target.value = ""; void addPhotos(files); }} />
              <input ref={galleryRef} type="file" accept="image/*" multiple style={{ display: "none" }} onChange={(e) => { const files = Array.from(e.target.files ?? []); e.target.value = ""; void addPhotos(files); }} />
            </div>
            {photos.length > 0 && (
              <div className="essay-photo-grid">
                {photos.map((p, i) => (
                  <div key={p.url} className="essay-photo-thumb">
                    <img src={p.url} alt={`第 ${i + 1} 张`} />
                    <span className="essay-photo-idx">第 {i + 1} 张</span>
                    <button className="icon-btn essay-photo-del" aria-label={`移除第 ${i + 1} 张照片`} onClick={() => setPhotos((prev) => prev.filter((_, j) => j !== i))}>
                      <IconClose width={13} height={13} />
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {mode === "ink" && (
          <div style={{ marginTop: 16 }}>
            <p className="small muted" style={{ marginBottom: 10, lineHeight: 1.6 }}>在下方手写板上书写作文（可点手写板工具栏加高页面），写完后转写核对再批改。篇幅很长时也可以手写一部分再用键盘补充。</p>
            <HandwritingPad value={ink} onChange={setInk} variant="essay" />
          </div>
        )}

        {mode === "text" && (
          <div className="field" style={{ marginTop: 16 }}>
            <div className="row between">
              <label>作文正文（段落之间换行）</label>
              <span className="small muted">当前 {essayLengthHint(text, isEnglish)}{targetWordCount > 0 ? ` · 目标 ≥ ${targetWordCount} ${isEnglish ? "词" : "字"}` : ""}</span>
            </div>
            <textarea rows={16} value={text} onChange={(e) => setText(e.target.value)} placeholder="在这里输入或粘贴你的作文正文。保留自然分段，不要混进老师之前的评语。" style={{ lineHeight: 1.85, fontSize: 14.5 }} />
          </div>
        )}

        {mode === "doc" && (
          <div style={{ marginTop: 16 }}>
            <p className="small muted" style={{ lineHeight: 1.65 }}>支持 .docx / .txt / .md 文档。提取文字后会进入确认页供你检查段落，确认无误再开始批改。</p>
            <div className="row" style={{ marginTop: 12, gap: 10, alignItems: "center", flexWrap: "wrap" }}>
              <button type="button" className="btn" onClick={() => docRef.current?.click()}><IconFiles width={16} height={16} />{docFile ? "重新选择文档" : "选择作文文档"}</button>
              {docFile && <span className="small">{docFile.name}</span>}
              <input ref={docRef} type="file" accept=".docx,.txt,.md,.markdown,text/plain,application/vnd.openxmlformats-officedocument.wordprocessingml.document" style={{ display: "none" }} onChange={(e) => { setDocFile(e.target.files?.[0] ?? null); e.target.value = ""; }} />
            </div>
          </div>
        )}

        {error && <div className="row small" style={{ marginTop: 14, color: "var(--danger)", gap: 6 }}><IconWarning width={16} height={16} />{error}</div>}

        <div className="row between" style={{ marginTop: 20, paddingTop: 16, borderTop: "1px solid var(--line)", flexWrap: "wrap", gap: 10 }}>
          <div className="small muted row" style={{ gap: 6, alignItems: "center" }}>
            <BloraAvatar size={18} />
            <span>评分模型：严格使用你在「设置」中配置的模型</span>
          </div>
          <div className="row" style={{ gap: 8 }}>
            {mode !== "text" && mode !== "ink" && (
              <button type="button" className="btn" disabled={submitting} onClick={() => setMode("text")}>改为直接粘贴文本</button>
            )}
            <button type="button" className="btn primary" disabled={submitting} onClick={() => void submit()}>
              {submitting ? "正在提交…" : mode === "text" ? "提交并开始精细批改" : "提交作文并转写核对"}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
