export interface InkRegion {
  label: string;
  text: string;
}

interface Pt {
  x: number;
  y: number;
}

function pointInPolygon(x: number, y: number, poly: Pt[]): boolean {
  if (poly.length < 3) return false;
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const xi = poly[i].x, yi = poly[i].y;
    const xj = poly[j].x, yj = poly[j].y;
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi + 1e-9) + xi) inside = !inside;
  }
  return inside;
}

function distToSegment(p: Pt, a: Pt, b: Pt): number {
  const dx = b.x - a.x, dy = b.y - a.y;
  const lenSq = dx * dx + dy * dy;
  if (lenSq < 1e-6) return Math.hypot(p.x - a.x, p.y - a.y);
  const t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / lenSq));
  return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
}

function parsePathClientPoints(svgPath: string, root: HTMLElement): Pt[] {
  const rect = root.getBoundingClientRect();
  const nums = (svgPath.match(/-?\d+(?:\.\d+)?/g) ?? []).map(Number);
  const pts: Pt[] = [];
  for (let i = 0; i + 1 < nums.length; i += 2) {
    const x = rect.left + (nums[i] / 1000) * rect.width;
    const y = rect.top + (nums[i + 1] / 600) * rect.height;
    const prev = pts[pts.length - 1];
    if (!prev || Math.hypot(x - prev.x, y - prev.y) >= 3) pts.push({ x, y });
  }
  return pts;
}

function collectRegionTextNodes(root: HTMLElement, container: HTMLElement, skipOptKey: boolean): Text[] {
  const out: Text[] = [];
  const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      const el = node.parentElement;
      if (!el || !root.contains(el)) return NodeFilter.FILTER_REJECT;
      if (el.closest(".annot-toolbar, .annot-editor, .annot-marker, .annot-hint")) return NodeFilter.FILTER_REJECT;
      if (skipOptKey && el.closest(".opt-key")) return NodeFilter.FILTER_REJECT;
      if (!node.textContent?.trim()) return NodeFilter.FILTER_REJECT;
      return NodeFilter.FILTER_ACCEPT;
    },
  });
  let n = walker.nextNode();
  while (n) {
    out.push(n as Text);
    n = walker.nextNode();
  }
  return out;
}

/**
 * Identify which characters of the question a stroke actually circled / underlined.
 * Uses live DOM character geometry inside the question card, so Blora receives the
 * exact quoted text (and where on the question it came from) instead of bare SVG paths.
 */
export function computeInkExcerptFromPath(
  root: HTMLElement | null,
  svgPath: string,
): { excerpt: string; regions: InkRegion[] } {
  if (!root || !svgPath) return { excerpt: "", regions: [] };
  const rawPts = parsePathClientPoints(svgPath, root);
  if (rawPts.length < 2) return { excerpt: "", regions: [] };
  const pts = rawPts.length > 160 ? rawPts.filter((_, i) => i % Math.ceil(rawPts.length / 160) === 0 || i === rawPts.length - 1) : rawPts;

  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const p of pts) {
    if (p.x < minX) minX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.x > maxX) maxX = p.x;
    if (p.y > maxY) maxY = p.y;
  }
  const pad = 16;
  const bbox = { left: minX - pad, top: minY - pad, right: maxX + pad, bottom: maxY + pad };

  const regions: InkRegion[] = [];
  const groups: Array<{ label: string; container: HTMLElement; skipOptKey: boolean }> = [];
  const stem = root.querySelector<HTMLElement>(".q-stem");
  if (stem) groups.push({ label: "题干", container: stem, skipOptKey: false });
  root.querySelectorAll<HTMLElement>(".option").forEach((opt) => {
    const key = opt.querySelector(".opt-key")?.textContent?.trim() || "";
    groups.push({ label: key ? `选项 ${key}` : "选项", container: opt, skipOptKey: true });
  });
  const material = root.querySelector<HTMLElement>(".q-material-body");
  if (material) groups.push({ label: "材料", container: material, skipOptKey: false });

  let budget = 3200;
  for (const g of groups) {
    const nodes = collectRegionTextNodes(root, g.container, g.skipOptKey);
    let regionText = "";
    for (const node of nodes) {
      if (budget <= 0) break;
      const text = node.textContent ?? "";
      const full = document.createRange();
      full.selectNodeContents(node);
      const lineRects = Array.from(full.getClientRects());
      const overlapsBbox = lineRects.some((r) => r.right > bbox.left && r.left < bbox.right && r.bottom > bbox.top && r.top < bbox.bottom);
      if (!overlapsBbox) continue;

      const hit = new Array<boolean>(text.length).fill(false);
      const range = document.createRange();
      for (let i = 0; i < text.length && budget > 0; i++) {
        budget--;
        const ch = text[i];
        if (/\s/.test(ch)) continue;
        range.setStart(node, i);
        range.setEnd(node, i + 1);
        const cr = range.getBoundingClientRect();
        if (!cr.width && !cr.height) continue;
        const cx = cr.left + cr.width / 2;
        const cy = cr.top + cr.height / 2;
        if (cx < bbox.left || cx > bbox.right || cy < bbox.top || cy > bbox.bottom) continue;
        const threshold = Math.max(12, cr.height * 0.72);
        let inside = pointInPolygon(cx, cy, pts);
        if (!inside) {
          for (let k = 0; k < pts.length - 1; k++) {
            if (distToSegment({ x: cx, y: cy }, pts[k], pts[k + 1]) < threshold) {
              inside = true;
              break;
            }
          }
        }
        hit[i] = inside;
      }

      // Extract runs of selected characters, bridging tiny gaps (spaces / punctuation).
      let run = "";
      for (let i = 0; i < text.length; i++) {
        if (hit[i]) {
          run += text[i];
        } else if (run) {
          // look ahead for a short gap before next hit
          let j = i + 1;
          while (j < text.length && j - i <= 2 && !hit[j]) j++;
          if (j < text.length && hit[j] && j - i <= 2) {
            run += text.slice(i, j);
            i = j - 1;
          } else {
            const clean = run.replace(/\s+/g, " ").trim();
            if (clean) regionText += (regionText && !/[，。、；,.\s]$/.test(regionText) ? " / " : "") + clean;
            run = "";
          }
        }
      }
      if (run.trim()) {
        const clean = run.replace(/\s+/g, " ").trim();
        if (clean) regionText += (regionText ? " / " : "") + clean;
      }
    }
    if (regionText) regions.push({ label: g.label, text: regionText.slice(0, 160) });
  }

  const excerpt = regions.map((r) => `${r.label}中的「${r.text}」`).join("；");
  return { excerpt, regions };
}
