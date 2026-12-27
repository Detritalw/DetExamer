import { useEffect, useRef, useState } from "react";
import { BloraStar } from "./BloraLoader";

const BUSY_STATUSES = new Set(["uploaded", "queued", "extracting", "parsing"]);

const DEFAULT_ACTIVITY: Record<string, string> = {
  uploaded: "排队等待 Blora 解析…",
  queued: "排队等待 Blora 解析…",
  extracting: "正在读取源文件并提取试卷内容…",
  parsing: "Blora 正在识别题目、答案与解析…",
};

const FADE_OUT_MS = 180;

/**
 * Live current-action indicator on parsing cards. The Blora star loader stays
 * fixed while the current-action label crossfades (fade out -> swap -> fade in)
 * whenever Blora moves to a new step.
 */
export function ParseActivity({
  status,
  activity,
  fallback,
  variant = "card",
  className,
}: {
  status: string;
  activity?: string | null;
  fallback?: string;
  variant?: "card" | "inline" | "banner";
  className?: string;
}) {
  const target = activity?.trim() || fallback || DEFAULT_ACTIVITY[status] || "Blora 正在解析…";
  const [displayed, setDisplayed] = useState(target);
  const [fading, setFading] = useState(false);
  const latestTargetRef = useRef(target);
  latestTargetRef.current = target;
  const displayedRef = useRef(displayed);
  displayedRef.current = displayed;

  useEffect(() => {
    if (target === displayedRef.current) return;
    setFading(true);
    const reduced =
      typeof window !== "undefined" && Boolean(window.matchMedia?.("(prefers-reduced-motion: reduce)").matches);
    const timer = window.setTimeout(() => {
      setDisplayed(latestTargetRef.current);
      // Two frames so the browser paints the new text at opacity 0 before fading it in.
      window.requestAnimationFrame(() => {
        window.requestAnimationFrame(() => setFading(false));
      });
    }, reduced ? 0 : FADE_OUT_MS);
    return () => window.clearTimeout(timer);
  }, [target]);

  if (!BUSY_STATUSES.has(status)) return null;

  return (
    <div
      className={`parse-activity ${variant}${fading ? " is-fading" : ""}${className ? ` ${className}` : ""}`}
      role="status"
      aria-live="polite"
      aria-label={`当前解析动作：${displayed}`}
    >
      <BloraStar size={variant === "inline" ? 14 : variant === "banner" ? 22 : 18} />
      <div className="parse-activity-body">
        {variant === "banner" && <div className="parse-activity-eyebrow">Blora 正在解析 · 当前动作</div>}
        <span className="parse-activity-label" title={displayed}>{displayed}</span>
      </div>
    </div>
  );
}
