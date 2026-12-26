import type { ReactNode } from "react";

export interface HighlightSpec {
  id: string;
  quote: string;
  color?: string;
  target?: string;
}

function escapeRe(ch: string): string {
  return ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Build a whitespace-tolerant regex for a quote (works for both CJK and spaced
 * Latin text so a model quote still matches across line breaks).
 */
function quoteRegex(quote: string): RegExp | null {
  const chars = Array.from(quote.trim().slice(0, 120)).filter((c) => !/\s/.test(c));
  if (!chars.length) return null;
  return new RegExp(chars.map(escapeRe).join("\\s*"), "g");
}

/**
 * Wrap quoted substrings of `text` in <mark class="blora-hl"> spans.
 * Stable keys per highlight id + position mean a highlight sweeps in exactly once
 * when added and never replays on unrelated re-renders.
 */
export function highlightTextNodes(
  text: string,
  highlights: HighlightSpec[],
  targetKind: "stem" | "options" | "material",
): ReactNode {
  if (!text) return text;
  const relevant = highlights
    .filter((h) => h.quote && h.quote.trim() && (!h.target || h.target === "all" || h.target === targetKind))
    .sort((a, b) => b.quote.length - a.quote.length);
  if (!relevant.length) return text;

  const spans: Array<{ start: number; end: number; item: HighlightSpec }> = [];
  const overlaps = (s: number, e: number) => spans.some((sp) => s < sp.end && e > sp.start);
  for (const item of relevant) {
    const re = quoteRegex(item.quote);
    if (!re) continue;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text))) {
      const s = m.index;
      const e = m.index + m[0].length;
      if (e > s && !overlaps(s, e)) spans.push({ start: s, end: e, item });
    }
  }
  if (!spans.length) return text;
  spans.sort((a, b) => a.start - b.start);

  const nodes: ReactNode[] = [];
  let cursor = 0;
  spans.forEach((sp, idx) => {
    if (sp.start > cursor) nodes.push(text.slice(cursor, sp.start));
    const color = sp.item.color && /^#[0-9a-fA-F]{6}$/.test(sp.item.color) ? sp.item.color : undefined;
    nodes.push(
      <mark
        key={`hl-${sp.item.id}-${sp.start}-${sp.end}-${idx}`}
        className="blora-hl"
        data-annotation-id={sp.item.id}
        style={
          color
            ? { backgroundImage: `linear-gradient(90deg, ${color}55, ${color}55)` }
            : undefined
        }
      >
        {text.slice(sp.start, sp.end)}
      </mark>,
    );
    cursor = sp.end;
  });
  if (cursor < text.length) nodes.push(text.slice(cursor));
  return nodes;
}
