import { useEffect, useState } from "react";
import { highlightTextNodes, type HighlightSpec } from "./practice/highlights";
import { IconCollapse, IconFullscreen } from "../icons";

/**
 * Shared reading material / passage shown above a question. Questions that use
 * the same material carry the same `materialGroup`; `groupLabel` explains how
 * many questions share it so students know they are reading one common text.
 */
export function QuestionMaterial({
  material,
  groupLabel,
  defaultOpen = true,
  className,
  highlights,
}: {
  material: string | null | undefined;
  groupLabel?: string | null;
  defaultOpen?: boolean;
  className?: string;
  highlights?: HighlightSpec[];
}) {
  const [open, setOpen] = useState(defaultOpen);
  // expanded = show full passage height with no inner scroll box; open = visibility toggle.
  const [expanded, setExpanded] = useState(false);
  useEffect(() => {
    setOpen(defaultOpen);
    setExpanded(false);
  }, [material, defaultOpen]);
  const text = material?.trim();
  if (!text) return null;
  return (
    <div className={`q-material${open ? "" : " collapsed"}${expanded && open ? " expanded" : ""}${className ? ` ${className}` : ""}`}>
      <div className="q-material-head">
        <span className="q-material-badge">材料</span>
        {groupLabel && <span className="q-material-group">{groupLabel}</span>}
        <div className="q-material-actions">
          {open && (
            <button
              type="button"
              className="q-material-toggle"
              onClick={(e) => {
                e.stopPropagation();
                e.preventDefault();
                setExpanded((x) => !x);
              }}
              aria-pressed={expanded}
              title={expanded ? "恢复为限高滚动框，减少题干滚动距离" : "取消限高，完整展开整篇材料（方便圈画与阅读）"}
            >
              {expanded ? <IconCollapse width={13} height={13} /> : <IconFullscreen width={13} height={13} />}
              <span>{expanded ? "收为滚动框" : "展开全文"}</span>
            </button>
          )}
          <button
            type="button"
            className="q-material-toggle"
            onClick={(e) => {
              e.stopPropagation();
              e.preventDefault();
              setOpen((o) => !o);
            }}
            aria-expanded={open}
          >
            {open ? "收起材料" : "展开材料"}
          </button>
        </div>
      </div>
      {open && <div className="q-material-body">{highlights?.length ? highlightTextNodes(text, highlights, "material") : text}</div>}
    </div>
  );
}
