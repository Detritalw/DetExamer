import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { IconCheck, IconClose, IconSearch } from "../icons";
import { GlassSelect } from "./ui";

export interface ModelInfo {
  id: string;
  name?: string;
  provider?: string;
  series?: string;
  description?: string;
  upstreamId?: string;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const OPAQUE_ID_RE = /^model_\d{10,}/i;

export function isOpaqueId(id: string): boolean {
  return UUID_RE.test(id) || OPAQUE_ID_RE.test(id);
}

export function shortId(id: string): string {
  return id.length > 10 ? `${id.slice(0, 8)}…` : id;
}

const MODEL_TOKENS: Record<string, string> = {
  gpt: "GPT", claude: "Claude", gemini: "Gemini", qwen: "Qwen", glm: "GLM",
  deepseek: "DeepSeek", kimi: "Kimi", grok: "Grok", llama: "Llama", mistral: "Mistral",
  doubao: "Doubao", moonshot: "Moonshot", minimax: "MiniMax", ernie: "ERNIE",
  hunyuan: "Hunyuan", sonnet: "Sonnet", opus: "Opus", haiku: "Haiku",
  pro: "Pro", flash: "Flash", mini: "Mini", lite: "Lite", max: "Max",
  turbo: "Turbo", preview: "Preview", latest: "Latest", thinking: "Thinking",
  codex: "Codex", coder: "Coder", instruct: "Instruct", vision: "Vision",
  chat: "Chat", reasoner: "Reasoner", r1: "R1",
};

export function formatModelId(id: string): string {
  if (!id || isOpaqueId(id)) return "";
  // Drop trailing snapshot dates such as -20250929 / -2025-09-29.
  const cleaned = id.replace(/[-_](20\d{2}[-_]?\d{2}[-_]?\d{2})$/i, "");
  const tokens = cleaned.split(/[-_/\s]+/).filter(Boolean);
  const out: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    const lower = token.toLowerCase();
    // Merge adjacent short numbers: claude-sonnet-4-5 -> "4.5"
    if (/^\d{1,2}$/.test(token) && i + 1 < tokens.length && /^\d{1,2}$/.test(tokens[i + 1])) {
      out.push(`${token}.${tokens[i + 1]}`);
      i++;
      continue;
    }
    if (MODEL_TOKENS[lower]) {
      out.push(MODEL_TOKENS[lower]);
    } else if (/^v\d/i.test(token)) {
      out.push(`V${token.slice(1)}`);
    } else if (/^\d+[a-z]+$/i.test(token)) {
      out.push(token);
    } else {
      out.push(token.charAt(0).toUpperCase() + token.slice(1));
    }
  }
  return out.join(" ");
}

export function prettyModelName(m: Pick<ModelInfo, "id" | "name">): string {
  const name = (m.name ?? "").trim();
  if (name && name !== m.id) return name;
  if (m.id.toLowerCase() === "fusion") return "Fusion 多模型综合";
  const formatted = formatModelId(m.id);
  if (formatted) return formatted;
  return isOpaqueId(m.id) ? `未命名模型 ${shortId(m.id)}` : m.id;
}

export function modelMeta(m: ModelInfo | undefined): string {
  if (!m) return "";
  return [m.provider, m.series].filter((v): v is string => Boolean(v && v.trim())).join(" · ");
}

const providerOf = (m: ModelInfo) => m.provider?.trim() || "未分组";

export function ModelLibraryDialog({
  title,
  subtitle,
  models,
  selectedId,
  allowDefault = false,
  defaultLabel = "使用默认",
  onSelect,
  onClose,
}: {
  title: string;
  subtitle?: string;
  models: ModelInfo[];
  selectedId: string;
  allowDefault?: boolean;
  defaultLabel?: string;
  onSelect: (id: string) => void;
  onClose: () => void;
}) {
  const [query, setQuery] = useState("");
  const [provider, setProvider] = useState("");
  const [series, setSeries] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    inputRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const providers = useMemo(() => {
    const map = new Map<string, number>();
    for (const m of models) {
      const p = providerOf(m);
      map.set(p, (map.get(p) ?? 0) + 1);
    }
    return [...map.entries()].sort((a, b) => a[0].localeCompare(b[0], "zh"));
  }, [models]);

  const seriesList = useMemo(() => {
    const set = new Set<string>();
    for (const m of models) {
      const s = m.series?.trim();
      if (s) set.add(s);
    }
    return [...set].sort((a, b) => a.localeCompare(b, "zh"));
  }, [models]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return models.filter((m) => {
      if (provider && providerOf(m) !== provider) return false;
      if (series && (m.series ?? "").trim() !== series) return false;
      if (!q) return true;
      return [m.name ?? "", m.id, m.provider ?? "", m.series ?? "", m.upstreamId ?? ""].some((v) =>
        v.toLowerCase().includes(q),
      );
    });
  }, [models, query, provider, series]);

  const groups = useMemo(() => {
    const map = new Map<string, ModelInfo[]>();
    for (const m of filtered) {
      const p = providerOf(m);
      const list = map.get(p);
      if (list) list.push(m);
      else map.set(p, [m]);
    }
    return [...map.entries()].sort((a, b) => a[0].localeCompare(b[0], "zh"));
  }, [filtered]);

  const selected = models.find((m) => m.id === selectedId);

  return createPortal(
    <div
      className="model-picker-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="model-picker" role="dialog" aria-modal="true" aria-label={title}>
        <div className="model-picker-head">
          <div className="model-picker-title">
            <div>
              <h3>{title}</h3>
              <div className="small muted">
                {subtitle ? `${subtitle} · ` : ""}共 {models.length} 个可用模型
              </div>
            </div>
            <button className="btn ghost" onClick={onClose} aria-label="关闭"><IconClose width={16} height={16} /></button>
          </div>
          <div className="model-picker-tools">
            <div className="model-picker-search">
              <IconSearch width={16} height={16} />
              <input
                ref={inputRef}
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="搜索模型名称、系列、供应商…"
              />
            </div>
            <GlassSelect
              value={series}
              options={[{ value: "", label: "全部系列" }, ...seriesList.map((s) => ({ value: s, label: s }))]}
              onChange={setSeries}
              ariaLabel="按系列筛选"
              style={{ height: 38, minWidth: 128 }}
            />
          </div>
          <div className="model-picker-filters">
            <button className={`model-picker-chip ${provider === "" ? "on" : ""}`} onClick={() => setProvider("")}>
              全部 {models.length}
            </button>
            {providers.map(([p, count]) => (
              <button
                key={p}
                className={`model-picker-chip ${provider === p ? "on" : ""}`}
                onClick={() => setProvider(p)}
              >
                {p} {count}
              </button>
            ))}
          </div>
        </div>

        <div className="model-picker-list">
          {groups.length === 0 && (
            <p className="small muted" style={{ padding: "28px 10px", textAlign: "center" }}>
              没有匹配的模型
            </p>
          )}
          {groups.map(([p, list]) => (
            <div key={p} className="model-picker-group">
              <div className="model-picker-group-title">
                {p} · {list.length}
              </div>
              {list.map((m) => {
                const on = m.id === selectedId;
                const name = prettyModelName(m);
                const sub =
                  m.upstreamId && m.upstreamId !== name
                    ? m.upstreamId
                    : !m.upstreamId && m.name && m.name !== m.id
                      ? m.id
                      : "";
                return (
                  <button
                    key={m.id}
                    className={`model-picker-item ${on ? "on" : ""}`}
                    onClick={() => {
                      onSelect(m.id);
                      onClose();
                    }}
                    title={m.id}
                  >
                    <span className="mp-check">{on ? <IconCheck width={14} height={14} /> : null}</span>
                    <span className="mp-main">
                      <span className="mp-name">{name}</span>
                      {sub && <span className="mp-sub">{sub}</span>}
                    </span>
                    {m.series && <span className="pill">{m.series}</span>}
                  </button>
                );
              })}
            </div>
          ))}
        </div>

        <div className="model-picker-foot">
          <span className="small muted" style={{ minWidth: 0, overflowWrap: "anywhere" }}>
            {selected
              ? `当前已选：${prettyModelName(selected)}${modelMeta(selected) ? `（${modelMeta(selected)}）` : ""}`
              : selectedId
                ? `当前已选：${prettyModelName({ id: selectedId })}`
                : allowDefault
                  ? "未单独指定，将使用文本模型或默认"
                  : "尚未选择模型"}
          </span>
          <div className="row" style={{ flex: "none" }}>
            {allowDefault && (
              <button
                className="btn ghost"
                onClick={() => {
                  onSelect("");
                  onClose();
                }}
              >
                {defaultLabel}
              </button>
            )}
            <button className="btn" onClick={onClose}>关闭</button>
          </div>
        </div>
      </div>
    </div>,
    document.body,
  );
}
