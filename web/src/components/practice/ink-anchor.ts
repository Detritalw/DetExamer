/**
 * Character-anchored ink paths: keeps strokes anchored to the question text when
 * the question card reflows (e.g. opening/closing Blora, window resize).
 *
 * Each stroke binds to ONE primary anchor character (nearest to the stroke centroid),
 * and every coordinate pair stores a fixed client-px offset from that character.
 * Because all points follow a single character rigidly, a circle can never be torn
 * apart when neighboring lines reflow, and its shape/aspect ratio never distorts.
 */

export interface InkAnchors {
  /** [blockCode, charIndex] of the single primary anchor character */
  ch: [number, number];
  /** Flat [dx0, dy0, dx1, dy1, ...] client-px offsets from primary char top-left, per path coordinate pair */
  pts: number[];
}

export function isCharAnchors(a: unknown): a is InkAnchors {
  const x = a as InkAnchors | undefined;
  return Boolean(x && Array.isArray(x.ch) && x.ch.length === 2 && Array.isArray(x.pts) && (x.pts.length === 0 || typeof x.pts[0] === "number"));
}

interface TextSpan {
  node: Text;
  start: number;
  end: number;
}

interface BlockMap {
  code: number;
  container: HTMLElement | null;
  spans: TextSpan[];
  textLength: number;
  charCache: Map<number, { left: number; top: number; width: number; height: number } | null>;
}

function skipKeyForOption(skipOptKey: boolean, el: HTMLElement): boolean {
  if (skipOptKey && el.closest(".opt-key")) return true;
  if (el.closest(".annot-toolbar, .annot-editor, .annot-marker, .annot-hint, .annot-status, .annot-status-slot, .annot-quick-btn, .annot-undo, .q-material-toggle, .annot-legend, .ink-answer-pad")) return true;
  return false;
}

function collectTextSpans(root: HTMLElement, container: HTMLElement, skipOptKey: boolean): { spans: TextSpan[]; textLength: number } {
  const spans: TextSpan[] = [];
  let textLength = 0;
  const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      const el = node.parentElement;
      if (!el || !root.contains(el)) return NodeFilter.FILTER_REJECT;
      if (skipKeyForOption(skipOptKey, el)) return NodeFilter.FILTER_REJECT;
      const len = node.textContent?.length ?? 0;
      return len > 0 ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
    },
  });
  let n = walker.nextNode();
  while (n) {
    const t = n as Text;
    const len = t.textContent?.length ?? 0;
    if (len > 0) {
      spans.push({ node: t, start: textLength, end: textLength + len });
      textLength += len;
    }
    n = walker.nextNode();
  }
  return { spans, textLength };
}

function createBlocks(root: HTMLElement): BlockMap[] {
  const blocks: BlockMap[] = [];
  const add = (code: number, container: HTMLElement | null, skipOptKey: boolean) => {
    const { spans, textLength } = container ? collectTextSpans(root, container, skipOptKey) : { spans: [], textLength: 0 };
    blocks.push({ code, container, spans, textLength, charCache: new Map() });
  };
  add(0, root.querySelector<HTMLElement>(".q-stem"), false);
  root.querySelectorAll<HTMLElement>(".option").forEach((opt, i) => add(100 + i, opt, true));
  add(999, root.querySelector<HTMLElement>(".q-material-body"), false);
  return blocks;
}

function charRectFromMap(b: BlockMap, charIndex: number): { left: number; top: number; width: number; height: number } | null {
  if (charIndex < 0 || charIndex >= b.textLength) return null;
  if (b.charCache.has(charIndex)) return b.charCache.get(charIndex)!;
  for (let i = 0; i < b.spans.length; i++) {
    const s = b.spans[i];
    if (charIndex < s.start || charIndex >= s.end) continue;
    if (!s.node.isConnected) { b.charCache.set(charIndex, null); return null; }
    const local = charIndex - s.start;
    const r = document.createRange();
    r.setStart(s.node, local);
    r.setEnd(s.node, local + 1);
    const rect = r.getBoundingClientRect();
    const out = rect.width || rect.height ? { left: rect.left, top: rect.top, width: rect.width, height: rect.height } : null;
    b.charCache.set(charIndex, out);
    return out;
  }
  b.charCache.set(charIndex, null);
  return null;
}

function blockByCode(blocks: BlockMap[], code: number): BlockMap | undefined {
  return blocks.find((b) => b.code === code);
}

function extractNumbers(svgPath: string): number[] {
  return (svgPath.match(/-?\d+(?:\.\d+)?/g) ?? []).map(Number);
}

export function computeInkAnchors(root: HTMLElement | null, svgPath: string): InkAnchors | null {
  if (!root || !svgPath) return null;
  const area = root.getBoundingClientRect();
  if (!area.width || !area.height) return null;
  const nums = extractNumbers(svgPath);
  const pairCount = Math.floor(nums.length / 2);
  if (pairCount < 1) return null;

  const ptsClient: Array<{ x: number; y: number }> = [];
  let sumX = 0, sumY = 0;
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (let i = 0; i < pairCount; i++) {
    const cx = area.left + (nums[i * 2] / 1000) * area.width;
    const cy = area.top + (nums[i * 2 + 1] / 600) * area.height;
    ptsClient.push({ x: cx, y: cy });
    sumX += cx; sumY += cy;
    if (cx < minX) minX = cx; if (cx > maxX) maxX = cx;
    if (cy < minY) minY = cy; if (cy > maxY) maxY = cy;
  }
  const cx0 = sumX / pairCount, cy0 = sumY / pairCount;
  const pad = 96;
  const bbox = { left: minX - pad, top: minY - pad, right: maxX + pad, bottom: maxY + pad };

  // Only strokes that actually touch the material body may anchor to it (code 999).
  // Otherwise a stroke drawn outside the material (header, blank space next to a short stem)
  // can pick the nearest material character and later get clipped away with material ink.
  const materialEl = root.querySelector<HTMLElement>(".q-material-body");
  const materialRect = materialEl ? materialEl.getBoundingClientRect() : null;
  const touchesMaterial = Boolean(
    materialRect && materialRect.width && materialRect.height &&
    ptsClient.some((p) =>
      p.x >= materialRect.left - 2 && p.x <= materialRect.right + 2 &&
      p.y >= materialRect.top - 2 && p.y <= materialRect.bottom + 2,
    ),
  );

  // Choose ONE primary character near the stroke centroid (prefer chars inside/under the stroke bbox).
  let bestChar: { code: number; charIndex: number; left: number; top: number } | null = null;
  let bestDist = Infinity;
  const blocks = createBlocks(root);
  const r = document.createRange();
  let budget = 6000;
  for (const b of blocks) {
    if (!b.container) continue;
    if (b.code === 999 && !touchesMaterial) continue;
    if (b.code !== 999 && touchesMaterial) continue;
    const br = b.container.getBoundingClientRect();
    if (!br.width && !br.height) continue;
    if (br.left > bbox.right || br.left + br.width < bbox.left || br.top > bbox.bottom || br.top + br.height < bbox.top) continue;
    for (const s of b.spans) {
      if (budget <= 0) break;
      const text = s.node.textContent ?? "";
      r.selectNodeContents(s.node);
      const lineRects = Array.from(r.getClientRects());
      if (!lineRects.some((lr) => lr.right > bbox.left && lr.left < bbox.right && lr.bottom > bbox.top && lr.top < bbox.bottom)) continue;
      for (let local = 0; local < text.length && budget > 0; local++) {
        if (/\s/.test(text[local])) continue;
        budget--;
        const globalIdx = s.start + local;
        r.setStart(s.node, local);
        r.setEnd(s.node, local + 1);
        const cr = r.getBoundingClientRect();
        if (!cr.width && !cr.height) continue;
        b.charCache.set(globalIdx, { left: cr.left, top: cr.top, width: cr.width, height: cr.height });
        const chCx = cr.left + cr.width / 2, chCy = cr.top + cr.height / 2;
        const d = Math.hypot(chCx - cx0, chCy - cy0);
        if (d < bestDist) {
          bestDist = d;
          bestChar = { code: b.code, charIndex: globalIdx, left: cr.left, top: cr.top };
        }
      }
    }
  }
  if (!bestChar) return null;

  // Store the primary anchor's rect in cache (left/top at draw time) and per-pair offsets.
  bCacheWriteAnchorRect(blocks, bestChar);
  const offsets: number[] = [];
  for (const p of ptsClient) {
    offsets.push(Number((p.x - bestChar.left).toFixed(1)), Number((p.y - bestChar.top).toFixed(1)));
  }
  return { ch: [bestChar.code, bestChar.charIndex], pts: offsets };
}

function bCacheWriteAnchorRect(blocks: BlockMap[], c: { code: number; charIndex: number; left: number; top: number }) {
  const b = blockByCode(blocks, c.code);
  if (b && !b.charCache.has(c.charIndex)) {
    // measured above already cached via charCache.set; this is a safeguard only
    b.charCache.set(c.charIndex, { left: c.left, top: c.top, width: 1, height: 1 });
  }
}

function remapInkPathWithBlocks(
  blocks: BlockMap[],
  area: { left: number; top: number; width: number; height: number },
  svgPath: string,
  anchors: InkAnchors,
): string {
  if (!svgPath) return svgPath;
  const nums = extractNumbers(svgPath);
  const pairCount = Math.floor(nums.length / 2);
  if (pairCount < 1 || anchors.pts.length !== pairCount * 2) return svgPath;

  const b = blockByCode(blocks, anchors.ch[0]);
  let cr = b ? charRectFromMap(b, anchors.ch[1]) : null;
  if (!cr && b) cr = charRectFromMap(b, anchors.ch[1] - 1) ?? charRectFromMap(b, anchors.ch[1] + 1);
  if (!cr) {
    // Primary character not currently visible (e.g. collapsed material): keep previous path.
    return svgPath;
  }

  const mapped: number[] = [];
  for (let i = 0; i < pairCount; i++) {
    const px = cr.left + anchors.pts[i * 2];
    const py = cr.top + anchors.pts[i * 2 + 1];
    mapped.push(Number((((px - area.left) / area.width) * 1000).toFixed(1)), Number((((py - area.top) / area.height) * 600).toFixed(1)));
  }
  let k = 0;
  return svgPath.replace(/-?\d+(?:\.\d+)?/g, () => String(mapped[k++]));
}

export function remapInkPath(root: HTMLElement | null, svgPath: string, anchors?: InkAnchors | null): string {
  if (!root || !isCharAnchors(anchors) || !svgPath) return svgPath;
  const area = root.getBoundingClientRect();
  if (!area.width || !area.height) return svgPath;
  return remapInkPathWithBlocks(createBlocks(root), area, svgPath, anchors);
}

/** Remap many strokes sharing one text-span index and one cached character lookup (for smooth scroll remaps). */
export function remapAnchoredInksBatch(
  root: HTMLElement | null,
  items: Array<{ path: string; anchors?: InkAnchors }>,
): string[] {
  if (!root) return items.map((i) => i.path);
  const area = root.getBoundingClientRect();
  if (!area.width || !area.height) return items.map((i) => i.path);
  const blocks = createBlocks(root);
  return items.map((item) => {
    if (!isCharAnchors(item.anchors)) return item.path;
    return remapInkPathWithBlocks(blocks, area, item.path, item.anchors);
  });
}
