import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { GlassSelect } from "../ui";
import { IconClose } from "../../icons";

type SourceKind = "mistakes" | "weak" | "filter" | "random";

const TYPE_OPTIONS: Array<[string, string]> = [
  ["single", "单选"],
  ["multiple", "多选"],
  ["judge", "判断"],
  ["fill", "填空"],
  ["essay", "解答"],
];

export function CustomPracticeModal({
  subjects,
  knowledgePoints,
  weakPoints,
  onClose,
  onStart,
}: {
  subjects: string[];
  knowledgePoints: string[];
  weakPoints: string[];
  onClose: () => void;
  onStart: (payload: Record<string, unknown>) => Promise<void>;
}) {
  const [kind, setKind] = useState<SourceKind>("filter");
  const [limit, setLimit] = useState(10);
  const [subject, setSubject] = useState("all");
  const [kpsText, setKpsText] = useState("");
  const [selectedKps, setSelectedKps] = useState<string[]>([]);
  const [types, setTypes] = useState<string[]>([]);
  const [onlyWrong, setOnlyWrong] = useState(false);
  const [examMode, setExamMode] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);

  const toggleType = (t: string) => {
    setTypes((prev) => (prev.includes(t) ? prev.filter((x) => x !== t) : [...prev, t]));
  };

  const start = async () => {
    setBusy(true);
    setError(null);
    try {
      let source: Record<string, unknown>;
      if (kind === "mistakes") source = { kind: "mistakes", limit };
      else if (kind === "weak") source = { kind: "weak", limit };
      else if (kind === "random") source = { kind: "random", limit };
      else {
        const typedKps = kpsText.split(/[,，、\s]+/).map((s) => s.trim()).filter(Boolean);
        const allKps = Array.from(new Set([...selectedKps, ...typedKps]));
        source = {
          kind: "filter",
          limit,
          subject: subject === "all" ? undefined : subject,
          knowledgePoints: allKps.length ? allKps : undefined,
          types: types.length ? types : undefined,
          onlyWrong: onlyWrong || undefined,
        };
      }
      await onStart({ source, examMode });
    } catch (e) {
      setError(e instanceof Error ? e.message : "组卷失败");
    } finally {
      setBusy(false);
    }
  };

  return createPortal(
    <div className="ui-modal-backdrop" onClick={onClose}>
      <div className="card custom-modal" style={{ width: "min(620px, 100%)", maxHeight: "90vh", overflowY: "auto", animation: "scale-in .25s ease both" }} onClick={(e) => e.stopPropagation()}>
        <div className="row between" style={{ marginBottom: 14 }}>
          <h2 style={{ fontSize: 20 }}>自定义组卷练习</h2>
          <button className="icon-btn" style={{ width: 30, height: 30 }} onClick={onClose} aria-label="关闭"><IconClose width={15} height={15} /></button>
        </div>

        <div className="field" style={{ marginBottom: 12 }}>
          <label>组卷来源</label>
          <div className="segment" style={{ flexWrap: "wrap" }}>
            {([
              ["mistakes", "错题本错题"],
              ["weak", "薄弱知识点"],
              ["filter", "按条件筛选"],
              ["random", "随机抽题"],
            ] as Array<[SourceKind, string]>).map(([k, v]) => (
              <button key={k} className={kind === k ? "on" : ""} onClick={() => setKind(k)}>{v}</button>
            ))}
          </div>
        </div>

        {kind === "weak" && weakPoints.length > 0 && (
          <div className="small muted" style={{ marginBottom: 10 }}>将优先从这些薄弱点抽题：{weakPoints.slice(0, 5).join("、")}</div>
        )}

        {kind === "filter" && (
          <div className="stack" style={{ marginBottom: 12, gap: 10 }}>
            <div className="row" style={{ flexWrap: "wrap", gap: 10 }}>
              <div className="field" style={{ minWidth: 150 }}>
                <label>科目</label>
                <GlassSelect value={subject} options={[{ value: "all", label: "全部科目" }, ...subjects.map((s) => ({ value: s, label: s }))]} onChange={setSubject} style={{ height: 36 }} />
              </div>
              <div className="field" style={{ flex: 1, minWidth: 200 }}>
                <label>知识点（逗号分隔）</label>
                <input value={kpsText} onChange={(e) => setKpsText(e.target.value)} placeholder="例如：函数，导数" />
              </div>
            </div>
            {knowledgePoints.length > 0 && (
              <div className="row" style={{ gap: 6, flexWrap: "wrap" }}>
                {knowledgePoints.slice(0, 16).map((kp) => (
                  <button
                    key={kp}
                    className={`pick-chip ${selectedKps.includes(kp) ? "on" : ""}`}
                    onClick={() => setSelectedKps((prev) => (prev.includes(kp) ? prev.filter((x) => x !== kp) : [...prev, kp]))}
                  >
                    {kp}
                  </button>
                ))}
              </div>
            )}
            <div className="row" style={{ gap: 6, flexWrap: "wrap", alignItems: "center" }}>
              <span className="small muted">题型</span>
              {TYPE_OPTIONS.map(([k, label]) => (
                <button key={k} className={`pick-chip ${types.includes(k) ? "on" : ""}`} onClick={() => toggleType(k)}>{label}</button>
              ))}
            </div>
            <label className="row small" style={{ gap: 8, cursor: "pointer" }}>
              <input type="checkbox" checked={onlyWrong} onChange={(e) => setOnlyWrong(e.target.checked)} />
              只抽以前做错过的题
            </label>
          </div>
        )}

        <div className="field" style={{ marginBottom: 14, maxWidth: 180 }}>
          <label>题目数量</label>
          <input type="number" min={1} max={50} value={limit} onChange={(e) => setLimit(Math.min(50, Math.max(1, Number(e.target.value) || 1)))} />
        </div>

        <div className="field" style={{ marginBottom: 14 }}>
          <label>作答模式</label>
          <div className="custom-mode-grid">
            <button className={`custom-mode-card ${!examMode ? "on" : ""}`} onClick={() => setExamMode(false)}>
              <strong>逐题练习</strong>
              <span className="small muted">答一题看一题</span>
            </button>
            <button className={`custom-mode-card ${examMode ? "on" : ""}`} onClick={() => setExamMode(true)}>
              <strong>整卷考试</strong>
              <span className="small muted">交卷后统一判分</span>
            </button>
          </div>
        </div>

        {error && <div className="notice err" style={{ marginBottom: 12 }}>{error}</div>}
        <div className="row" style={{ justifyContent: "flex-end", gap: 8 }}>
          <button className="btn" onClick={onClose}>取消</button>
          <button className="btn primary" disabled={busy} onClick={start}>{busy ? "正在组卷…" : "生成练习并开始"}</button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
