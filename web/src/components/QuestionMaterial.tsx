import { useEffect, useState } from "react";
import { highlightTextNodes, type HighlightSpec } from "./practice/highlights";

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
  useEffect(() => {
    setOpen(defaultOpen);
  }, [material, defaultOpen]);
  const text = material?.trim();
  if (!text) return null;
  return (
    <div className={`q-material${open ? "" : " collapsed"}${className ? ` ${className}` : ""}`}>
      <div className="q-material-head">
        <span className="q-material-badge">材料</span>
        {groupLabel && <span className="q-material-group">{groupLabel}</span>}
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
      {open && <div className="q-material-body">{highlights?.length ? highlightTextNodes(text, highlights, "material") : text}</div>}
    </div>
  );
}
