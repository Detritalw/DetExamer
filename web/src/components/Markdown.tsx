import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";

interface RenderCtx {
  animate: boolean;
  counter: { n: number };
}

function renderChars(text: string, ctx: RenderCtx): ReactNode {
  if (!text) return null;
  if (!ctx.animate) return text;
  const spans: ReactNode[] = [];
  for (const ch of Array.from(text)) {
    const key = ctx.counter.n++;
    spans.push(
      <span key={`c${key}`} className="md-ch">
        {ch}
      </span>,
    );
  }
  return spans;
}

const INLINE_PATTERN =
  /(`[^`\n]+`|\*\*[^*\n]+\*\*|__[^_\n]+__|~~[^~\n]+~~|\[[^\]\n]+\]\([^)\n]+\)|\*[^*\n]+\*|_[^_\n]+_)/g;

function safeHref(raw: string): string | null {
  const href = raw.trim();
  if (!href) return null;
  if (/^(https?:|mailto:)/i.test(href)) return href;
  if (href.startsWith("/") || href.startsWith("#")) return href;
  return null;
}

function renderInline(text: string, ctx: RenderCtx, keyBase: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  if (!text) return nodes;
  const re = new RegExp(INLINE_PATTERN.source, "g");
  let last = 0;
  let index = 0;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text))) {
    if (match.index > last) nodes.push(renderChars(text.slice(last, match.index), ctx));
    const token = match[0];
    const key = `${keyBase}-i${index++}`;
    if (token.startsWith("`")) {
      nodes.push(<code key={key}>{renderChars(token.slice(1, -1), ctx)}</code>);
    } else if (token.startsWith("**") || token.startsWith("__")) {
      nodes.push(<strong key={key}>{renderInline(token.slice(2, -2), ctx, key)}</strong>);
    } else if (token.startsWith("~~")) {
      nodes.push(<del key={key}>{renderInline(token.slice(2, -2), ctx, key)}</del>);
    } else if (token.startsWith("[")) {
      const link = token.match(/^\[([^\]]+)\]\(([^)]+)\)$/);
      if (link) {
        const href = safeHref(link[2]);
        if (href) {
          const external = /^(https?:|mailto:)/i.test(href);
          nodes.push(
            <a
              key={key}
              href={href}
              target={external ? "_blank" : undefined}
              rel={external ? "noreferrer noopener" : undefined}
            >
              {renderInline(link[1], ctx, key)}
            </a>,
          );
        } else {
          nodes.push(renderChars(token, ctx));
        }
      } else {
        nodes.push(renderChars(token, ctx));
      }
    } else {
      nodes.push(<em key={key}>{renderInline(token.slice(1, -1), ctx, key)}</em>);
    }
    last = match.index + token.length;
  }
  if (last < text.length) nodes.push(renderChars(text.slice(last), ctx));
  return nodes;
}

function renderInlineWithBreaks(text: string, ctx: RenderCtx, keyBase: string): ReactNode[] {
  const lines = text.split("\n");
  const nodes: ReactNode[] = [];
  lines.forEach((line, i) => {
    if (i > 0) nodes.push(<br key={`${keyBase}-br-${i}`} />);
    nodes.push(...renderInline(line, ctx, `${keyBase}-l${i}`));
  });
  return nodes;
}

function isListLine(line: string): boolean {
  return /^\s*(?:[-*+]|\d+\.)\s+/.test(line);
}

function isBlockStart(line: string): boolean {
  return (
    /^\s*$/.test(line) ||
    /^\s*```/.test(line) ||
    /^#{1,6}\s+/.test(line) ||
    /^\s*>/.test(line) ||
    /^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/.test(line) ||
    isListLine(line)
  );
}

function splitTableRow(line: string): string[] {
  return line.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((c) => c.trim());
}

function headingElement(level: number, key: string, content: ReactNode[]): ReactNode {
  if (level <= 1) return <h1 key={key} className="md-h">{content}</h1>;
  if (level === 2) return <h2 key={key} className="md-h">{content}</h2>;
  if (level === 3) return <h3 key={key} className="md-h">{content}</h3>;
  if (level === 4) return <h4 key={key} className="md-h">{content}</h4>;
  if (level === 5) return <h5 key={key} className="md-h">{content}</h5>;
  return <h6 key={key} className="md-h">{content}</h6>;
}

function renderBlocks(text: string, ctx: RenderCtx, keyPrefix: string): ReactNode[] {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const out: ReactNode[] = [];
  let i = 0;
  let blockIndex = 0;

  while (i < lines.length) {
    const line = lines[i];
    if (/^\s*$/.test(line)) {
      i++;
      continue;
    }
    const key = `${keyPrefix}-b${blockIndex++}`;

    const fence = line.match(/^\s*```\s*([\w+-]*)\s*$/);
    if (fence) {
      const code: string[] = [];
      i++;
      while (i < lines.length && !/^\s*```\s*$/.test(lines[i])) {
        code.push(lines[i]);
        i++;
      }
      if (i < lines.length) i++;
      out.push(
        <pre key={key} className="md-pre">
          <code>{renderChars(code.join("\n"), ctx)}</code>
        </pre>,
      );
      continue;
    }

    const heading = line.match(/^(#{1,6})\s+(.*?)\s*#*\s*$/);
    if (heading) {
      const level = heading[1].length;
      out.push(headingElement(level, key, renderInline(heading[2], ctx, key)));
      i++;
      continue;
    }

    if (/^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
      out.push(<hr key={key} />);
      i++;
      continue;
    }

    if (/^\s*>/.test(line)) {
      const quoteLines: string[] = [];
      while (i < lines.length && /^\s*>/.test(lines[i])) {
        quoteLines.push(lines[i].replace(/^\s*>\s?/, ""));
        i++;
      }
      out.push(<blockquote key={key}>{renderBlocks(quoteLines.join("\n"), ctx, `${key}-q`)}</blockquote>);
      continue;
    }

    // Simple GFM pipe table
    if (line.includes("|") && i + 1 < lines.length && /^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/.test(lines[i + 1])) {
      const header = splitTableRow(line);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && !/^\s*$/.test(lines[i]) && lines[i].includes("|")) {
        rows.push(splitTableRow(lines[i]));
        i++;
      }
      out.push(
        <div key={key} className="md-table-wrap">
          <table>
            <thead>
              <tr>
                {header.map((cell, ci) => (
                  <th key={ci}>{renderInline(cell, ctx, `${key}-th${ci}`)}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((row, ri) => (
                <tr key={ri}>
                  {header.map((_, ci) => (
                    <td key={ci}>{renderInline(row[ci] ?? "", ctx, `${key}-td${ri}-${ci}`)}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>,
      );
      continue;
    }

    if (isListLine(line)) {
      const ordered = /^\s*\d+\.\s+/.test(line);
      const firstMatch = line.match(/^\s*(\d+)\.\s+/);
      const start = ordered && firstMatch ? Number(firstMatch[1]) : 1;
      const items: string[] = [];
      while (i < lines.length && !/^\s*$/.test(lines[i])) {
        const current = lines[i];
        const item = current.match(/^\s*(?:[-*+]|\d+\.)\s+(.*)$/);
        if (item) {
          items.push(item[1]);
          i++;
          continue;
        }
        if (/^\s+/.test(current) && items.length > 0) {
          items[items.length - 1] += `\n${current.trim()}`;
          i++;
          continue;
        }
        break;
      }
      const children = items.map((item, idx) => (
        <li key={`${key}-li-${idx}`}>{renderInlineWithBreaks(item, ctx, `${key}-li${idx}`)}</li>
      ));
      out.push(
        ordered ? (
          <ol key={key} start={start}>
            {children}
          </ol>
        ) : (
          <ul key={key}>{children}</ul>
        ),
      );
      continue;
    }

    const paraLines: string[] = [line];
    i++;
    while (i < lines.length && !isBlockStart(lines[i])) {
      paraLines.push(lines[i]);
      i++;
    }
    out.push(<p key={key}>{renderInlineWithBreaks(paraLines.join("\n"), ctx, key)}</p>);
  }
  return out;
}

/**
 * Lightweight Markdown renderer (headings, lists, quotes, tables, fenced code,
 * inline emphasis/code/links). HTML is never injected; everything is rendered
 * as React nodes. With `animate`, each character is wrapped in a span that
 * fades in when it first mounts, giving a character-by-character reveal.
 */
export function Markdown({
  text,
  animate = false,
  className,
}: {
  text: string;
  animate?: boolean;
  className?: string;
}) {
  const blocks = useMemo(
    () => renderBlocks(text ?? "", { animate, counter: { n: 0 } }, "md"),
    [text, animate],
  );
  return (
    <div className={`md${animate ? " md-animate" : ""}${className ? ` ${className}` : ""}`}>
      {blocks}
    </div>
  );
}

/**
 * Blora reply renderer: reveals streamed text smoothly with block-level fade-in
 * (no per-character <span>/blur wrappers, cheap on low-end browsers).
 * History messages render statically; live messages reveal as tokens arrive.
 */
export function BloraReply({
  text,
  streaming = false,
  animate = false,
  className,
}: {
  text: string;
  streaming?: boolean;
  animate?: boolean;
  className?: string;
}) {
  const chars = useMemo(() => Array.from(text ?? ""), [text]);
  const shouldReveal = streaming || animate;
  const [shown, setShown] = useState(() => (shouldReveal ? Math.min(chars.length, 6) : chars.length));
  const [caughtUp, setCaughtUp] = useState(!shouldReveal);

  const shownRef = useRef(shown);
  const charsRef = useRef(chars);
  charsRef.current = chars;
  const streamingRef = useRef(streaming);
  streamingRef.current = streaming;
  const caughtUpRef = useRef(caughtUp);
  caughtUpRef.current = caughtUp;

  // Persistent RAF loop while revealing: never cancelled by incoming tokens,
  // sleeps when caught up with a finished stream (no idle 60fps wakeups).
  useEffect(() => {
    if (!shouldReveal) {
      shownRef.current = charsRef.current.length;
      setShown(shownRef.current);
      caughtUpRef.current = true;
      setCaughtUp(true);
      return;
    }
    let raf = 0;
    let running = true;
    let lastPaint = 0;
    const tick = (now: number) => {
      if (!running) return;
      const target = charsRef.current;
      if (shownRef.current > target.length) shownRef.current = target.length;
      const backlog = target.length - shownRef.current;
      if (backlog > 0 && (backlog > 8 || now - lastPaint >= 32)) {
        const step = backlog > 300 ? 48 : backlog > 120 ? 20 : backlog > 40 ? 8 : backlog > 12 ? 4 : 2;
        shownRef.current = Math.min(target.length, shownRef.current + step);
        lastPaint = now;
        setShown(shownRef.current);
        if (caughtUpRef.current) {
          caughtUpRef.current = false;
          setCaughtUp(false);
        }
      } else if (backlog <= 0 && !streamingRef.current) {
        if (!caughtUpRef.current) {
          caughtUpRef.current = true;
          setCaughtUp(true);
        }
        return; // idle: stop RAF until props change
      }
      raf = window.requestAnimationFrame(tick);
    };
    raf = window.requestAnimationFrame(tick);
    return () => {
      running = false;
      window.cancelAnimationFrame(raf);
    };
  }, [shouldReveal, streaming]);

  const finished = !shouldReveal || (caughtUp && shown >= chars.length);
  if (finished) {
    return <Markdown text={text ?? ""} className={className} />;
  }
  const visible = chars.slice(0, shown).join("");
  return (
    <div className="blora-stream-wrap">
      <Markdown text={visible} className={className} />
    </div>
  );
}
