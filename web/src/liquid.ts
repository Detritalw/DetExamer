/* 晶液 Liquid — lens layer backed by the official CrewRouterLiquidOptics engine
 * (/vendor/liquid-optics.js, loaded in index.html).
 *
 * · Uses the canonical optical profiles (window / capsule / menu / panel) and
 *   surface modes: persistent glass (window, capsule) uses `surface: "backdrop"`
 *   so the center of the glass stays crisp and only the rim refracts; floating
 *   menus use `surface: "overlay"`. No RGB screen-blend mudding or full-pane blur.
 * · Only persistent glass carries a lens; text/content sheets and the transparent
 *   window chrome bar never register, and low-power mode disables `--lens` in CSS.
 */

interface OpticsEngine {
  lensParams: (profile: string, w: number, h: number, r: number, opts: { surface: string }) => Record<string, unknown> | null;
  displacementMap: (w: number, h: number, params: Record<string, unknown>) => string | { sliced: true } | null;
  filterMarkup: (map: unknown, w: number, h: number, params: Record<string, unknown>) => string;
  patchFilter: (filter: SVGFilterElement, markup: string) => void;
  createFilter: (defs: SVGElement, id: string) => SVGFilterElement;
  registerDefsRoot?: (el: Element) => void;
  unregisterDefsRoot?: (el: Element) => void;
}

declare global {
  interface Window {
    CrewRouterLiquidOptics?: OpticsEngine;
  }
}

interface LensTarget {
  selector: string;
  profile: string;
  surface: string;
}

const TARGETS: LensTarget[] = [
  { selector: ".topbar-capsule", profile: "capsule", surface: "backdrop" },
  // .focus-bar is transparent chrome on the window glass — never a separate lens.
  { selector: ".main", profile: "window", surface: "backdrop" },
  { selector: ".auth-card", profile: "window", surface: "backdrop" },
  { selector: ".confirm-dialog", profile: "panel", surface: "overlay" },
  { selector: ".model-picker", profile: "panel", surface: "overlay" },
  { selector: ".ui-popover", profile: "menu", surface: "overlay" },
  { selector: ".notif-pop", profile: "menu", surface: "overlay" },
  { selector: ".account-pop", profile: "menu", surface: "overlay" },
  { selector: ".annot-editor", profile: "menu", surface: "overlay" },
  { selector: ".answer-sheet-pop", profile: "menu", surface: "overlay" },
];

const SELECTOR = TARGETS.map((t) => t.selector).join(",");
const NS = "http://www.w3.org/2000/svg";

export function startLiquidLens(): () => void {
  if (typeof document === "undefined" || typeof window === "undefined") return () => {};
  const opticsMaybe = window.CrewRouterLiquidOptics;
  const isChromium = /Chrome\/\d/.test(navigator.userAgent) && !/Firefox\//.test(navigator.userAgent);
  if (!opticsMaybe || !isChromium) return () => {};
  const optics: OpticsEngine = opticsMaybe;

  const defs = document.createElementNS(NS, "svg");
  defs.id = "detexam-lens-defs";
  defs.setAttribute("width", "0");
  defs.setAttribute("height", "0");
  defs.setAttribute("aria-hidden", "true");
  defs.style.cssText = "position:absolute;width:0;height:0;overflow:hidden;pointer-events:none";
  document.body.append(defs);
  optics.registerDefsRoot?.(defs);

  let serial = 0;
  const lenses = new Map<HTMLElement, { filter: SVGFilterElement; target: LensTarget; key: string }>();

  function updateLens(el: HTMLElement): void {
    const lens = lenses.get(el);
    if (!lens) return;
    if (!el.isConnected) {
      lens.filter.remove();
      lenses.delete(el);
      resizeObserver.unobserve(el);
      return;
    }
    const w = el.offsetWidth;
    const h = el.offsetHeight;
    if (!w || !h) return;
    const cs = getComputedStyle(el);
    const rawR = parseFloat(cs.borderTopLeftRadius) || 0;
    const r = Math.round(Math.min(cs.borderTopLeftRadius.endsWith("%") ? (Math.min(w, h) * rawR) / 100 : rawR, w / 2, h / 2));
    const key = [w, h, r, lens.target.profile, lens.target.surface].join("|");
    if (lens.key === key) return;
    const params = optics.lensParams(lens.target.profile, w, h, r, { surface: lens.target.surface });
    if (!params) return;
    const map = optics.displacementMap(w, h, { ...params, r: Math.round((params.r as number) ?? r) });
    if (!map) return;
    lens.key = key;
    lens.filter.setAttribute("width", String(w));
    lens.filter.setAttribute("height", String(h));
    optics.patchFilter(lens.filter, optics.filterMarkup(map, w, h, params));
    el.style.setProperty("--lens", `url(#${lens.filter.id})`);
  }

  const resizeObserver = new ResizeObserver((entries) => {
    for (const entry of entries) updateLens(entry.target as HTMLElement);
  });

  function targetFor(el: HTMLElement): LensTarget | undefined {
    return TARGETS.find((t) => el.matches(t.selector));
  }

  function register(el: HTMLElement): void {
    if (lenses.has(el)) return;
    const target = targetFor(el);
    if (!target) return;
    const id = `dex-lens-${++serial}`;
    const filter = optics.createFilter(defs, id);
    lenses.set(el, { filter, target, key: "" });
    resizeObserver.observe(el);
    updateLens(el);
  }

  function scan(root: ParentNode = document): void {
    root.querySelectorAll<HTMLElement>(SELECTOR).forEach(register);
  }

  scan();

  const mo = new MutationObserver((records) => {
    for (const rec of records) {
      for (const node of Array.from(rec.addedNodes)) {
        if (!(node instanceof HTMLElement)) continue;
        if (node.matches(SELECTOR)) register(node);
        node.querySelectorAll<HTMLElement>(SELECTOR).forEach(register);
      }
      for (const node of Array.from(rec.removedNodes)) {
        if (!(node instanceof HTMLElement)) continue;
        if (lenses.has(node)) updateLens(node);
        node.querySelectorAll<HTMLElement>(SELECTOR).forEach((el) => updateLens(el));
      }
    }
  });
  mo.observe(document.body, { childList: true, subtree: true });

  return () => {
    mo.disconnect();
    resizeObserver.disconnect();
    for (const [el, lens] of Array.from(lenses)) {
      lens.filter.remove();
      el.style.removeProperty("--lens");
    }
    lenses.clear();
    optics.unregisterDefsRoot?.(defs);
    defs.remove();
  };
}
