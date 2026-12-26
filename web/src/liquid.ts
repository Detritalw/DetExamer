/* 晶液 Liquid — lens layer, ported from BloraDesign3-ARCHIVE themes/skins/liquid/liquid.js.
 *
 * · Lensing, not frosting: per-element SVG displacement maps used as backdrop-filter.
 *   Inside the bezel the backdrop is sampled inward along the surface normal, with a slight
 *   per-channel depth split for the chromatic fringe, then recombined; blur stays a light
 *   touch so the middle of the glass remains clear. Only Chromium renders url() filters in
 *   backdrop-filter; other engines keep the CSS blur fallback declared in styles.css.
 * · Glass is only the control layer: topbar capsules, sidebar, window frames and floating
 *   menus/dialogs. Content sheets never register here.
 */

interface LensProfile {
  bezel: number;
  depth: number;
  blur: number;
  sat: number;
  bright: number;
  disp: [number, number, number] | null;
  res: number;
}

const PROFILES: Record<string, LensProfile> = {
  window: { bezel: 28, depth: 28, blur: 3, sat: 1.8, bright: 1.02, disp: [1, 1.07, 1.14], res: 0.5 },
  capsule: { bezel: 16, depth: 16, blur: 1.4, sat: 1.9, bright: 1.03, disp: [1, 1.07, 1.14], res: 1 },
  dock: { bezel: 16, depth: 14, blur: 1.4, sat: 2, bright: 1.04, disp: [1, 1.07, 1.14], res: 1 },
  menu: { bezel: 16, depth: 16, blur: 3, sat: 2, bright: 1.03, disp: [1, 1.07, 1.14], res: 1 },
  panel: { bezel: 26, depth: 24, blur: 3, sat: 1.9, bright: 1.02, disp: [1, 1.07, 1.14], res: 0.5 },
  toast: { bezel: 16, depth: 16, blur: 3, sat: 2, bright: 1.03, disp: [1, 1.07, 1.14], res: 1 },
};

const TARGETS: Array<[string, string]> = [
  [".topbar-capsule", "capsule"],
  [".focus-bar", "capsule"],
  // .main / .sidebar intentionally omitted: full-pane SVG displacement maps are
  // expensive to compute and composite per frame on low-end GPUs, and the 8px
  // window bezel hardly shows lensing. Plain CSS tint is used instead.
  [".auth-card", "window"],
  [".confirm-dialog", "panel"],
  [".model-picker", "panel"],
  [".ui-popover", "menu"],
  [".notif-pop", "menu"],
  [".account-pop", "menu"],
  [".annot-editor", "menu"],
];

const SELECTOR = TARGETS.map(([s]) => s).join(",");
const NS = "http://www.w3.org/2000/svg";

export function startLiquidLens(): () => void {
  if (typeof document === "undefined" || typeof window === "undefined") return () => {};
  const isChromium = /Chrome\/\d/.test(navigator.userAgent) && !/Firefox\//.test(navigator.userAgent);

  const defs = document.createElementNS(NS, "svg");
  defs.setAttribute("width", "0");
  defs.setAttribute("height", "0");
  defs.setAttribute("aria-hidden", "true");
  defs.style.cssText = "position:absolute;width:0;height:0;overflow:hidden;pointer-events:none";
  document.body.append(defs);

  const maps = new Map<string, string>();
  let serial = 0;
  const lenses = new Map<HTMLElement, { filter: SVGFilterElement; profile: string; key: string }>();

  /* Displacement map for a rounded rect: inside the bezel, pixels sample inward along the
   * surface normal (R/G = x/y offset around 128), strongest at the very edge. */
  function displacementMap(w: number, h: number, r: number, bezel: number, res: number): string {
    const key = [w, h, r, bezel, res].join("|");
    const cached = maps.get(key);
    if (cached) return cached;
    const W = Math.max(2, Math.round(w * res));
    const H = Math.max(2, Math.round(h * res));
    const c = document.createElement("canvas");
    c.width = W;
    c.height = H;
    const ctx = c.getContext("2d");
    if (!ctx) return "";
    const img = ctx.createImageData(W, H);
    const d = img.data;
    const hw = w / 2;
    const hh = h / 2;
    const rr = Math.min(r, hw, hh);
    for (let y = 0; y < H; y++) {
      const py = (y + 0.5) / res - hh;
      const ay = Math.abs(py);
      const sy = py < 0 ? -1 : 1;
      for (let x = 0; x < W; x++) {
        const px = (x + 0.5) / res - hw;
        const ax = Math.abs(px);
        const sx = px < 0 ? -1 : 1;
        const qx = ax - (hw - rr);
        const qy = ay - (hh - rr);
        let dist: number;
        let nx: number;
        let ny: number;
        if (qx > 0 && qy > 0) {
          const L = Math.hypot(qx, qy) || 1;
          dist = rr - L;
          nx = qx / L;
          ny = qy / L;
        } else if (qx > qy) {
          dist = rr - qx;
          nx = 1;
          ny = 0;
        } else {
          dist = rr - qy;
          nx = 0;
          ny = 1;
        }
        let t = 1 - dist / bezel;
        t = t < 0 ? 0 : t > 1 ? 1 : t;
        const m = Math.pow(t, 1.6);
        const i = (y * W + x) * 4;
        d[i] = 128 - sx * nx * m * 127;
        d[i + 1] = 128 - sy * ny * m * 127;
        d[i + 2] = 128;
        d[i + 3] = 255;
      }
    }
    ctx.putImageData(img, 0, 0);
    const url = c.toDataURL();
    maps.set(key, url);
    return url;
  }

  /* Without disp the lens bends all channels alike: the per-channel split is recombined with
   * screen blends, which assumes an opaque backdrop — inside a window (a translucent backdrop)
   * it would muddy the result. */
  function filterMarkup(url: string, w: number, h: number, p: LensProfile): string {
    const disp = (k: number, out: string) =>
      `<feDisplacementMap in="blur" in2="map" scale="${(2 * p.depth * k).toFixed(2)}" xChannelSelector="R" yChannelSelector="G" result="${out}"/>`;
    const only = (inp: string, row: string, out: string) =>
      `<feColorMatrix in="${inp}" type="matrix" values="${row}" result="${out}"/>`;
    const body = !p.disp
      ? disp(1, "disp")
      : disp(p.disp[0], "dr") +
        disp(p.disp[1], "dg") +
        disp(p.disp[2], "db") +
        only("dr", "1 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 1 0", "r") +
        only("dg", "0 0 0 0 0 0 1 0 0 0 0 0 0 0 0 0 0 0 1 0", "g") +
        only("db", "0 0 0 0 0 0 0 0 0 0 0 0 1 0 0 0 0 0 1 0", "b") +
        '<feBlend in="r" in2="g" mode="screen" result="rg"/><feBlend in="rg" in2="b" mode="screen" result="disp"/>';
    return `<feGaussianBlur in="SourceGraphic" stdDeviation="${p.blur}" edgeMode="duplicate" result="blur"/>
      <feImage href="${url}" x="0" y="0" width="${w}" height="${h}" preserveAspectRatio="none" result="map"/>
      ${body}
      <feColorMatrix in="disp" type="saturate" values="${p.sat}" result="sat"/>
      <feComponentTransfer in="sat"><feFuncR type="linear" slope="${p.bright}"/><feFuncG type="linear" slope="${p.bright}"/><feFuncB type="linear" slope="${p.bright}"/></feComponentTransfer>`;
  }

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
    const r = Math.min(parseFloat(getComputedStyle(el).borderTopLeftRadius) || 0, w / 2, h / 2);
    const p = PROFILES[lens.profile] ?? PROFILES.menu;
    const dark = document.documentElement.dataset.theme === "dark";
    const key = [w, h, r, dark].join("|");
    if (lens.key === key) return;
    lens.key = key;
    const prof = dark ? { ...p, bright: p.bright * 0.8 } : p;
    lens.filter.setAttribute("width", String(w));
    lens.filter.setAttribute("height", String(h));
    lens.filter.innerHTML = filterMarkup(
      displacementMap(w, h, Math.round(r), Math.min(p.bezel, w / 2, h / 2), p.res),
      w,
      h,
      prof,
    );
    el.style.setProperty("--lens", `url(#${lens.filter.id})`);
  }

  const resizeObserver = new ResizeObserver((entries) => {
    for (const entry of entries) updateLens(entry.target as HTMLElement);
  });

  function profileFor(el: HTMLElement): string {
    for (const [sel, profile] of TARGETS) if (el.matches(sel)) return profile;
    return "menu";
  }

  function register(el: HTMLElement, profile: string): void {
    if (!isChromium || lenses.has(el)) return;
    const filter = document.createElementNS(NS, "filter");
    filter.id = `dex-lens-${++serial}`;
    for (const [k, v] of Object.entries({
      x: 0,
      y: 0,
      filterUnits: "userSpaceOnUse",
      primitiveUnits: "userSpaceOnUse",
      "color-interpolation-filters": "sRGB",
    })) {
      filter.setAttribute(k, String(v));
    }
    defs.append(filter);
    lenses.set(el, { filter, profile, key: "" });
    resizeObserver.observe(el);
    updateLens(el);
  }

  function scan(root: ParentNode = document): void {
    root.querySelectorAll<HTMLElement>(SELECTOR).forEach((el) => register(el, profileFor(el)));
  }

  scan();

  const mo = new MutationObserver((records) => {
    for (const rec of records) {
      for (const node of Array.from(rec.addedNodes)) {
        if (!(node instanceof HTMLElement)) continue;
        if (node.matches(SELECTOR)) register(node, profileFor(node));
        node.querySelectorAll<HTMLElement>(SELECTOR).forEach((el) => register(el, profileFor(el)));
      }
      for (const node of Array.from(rec.removedNodes)) {
        if (!(node instanceof HTMLElement)) continue;
        if (lenses.has(node)) updateLens(node);
        node.querySelectorAll<HTMLElement>(SELECTOR).forEach((el) => updateLens(el));
      }
    }
  });
  mo.observe(document.body, { childList: true, subtree: true });

  // Theme changes alter the brightness factor baked into each lens.
  const themeObserver = new MutationObserver(() => {
    for (const el of Array.from(lenses.keys())) updateLens(el);
  });
  themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });

  return () => {
    mo.disconnect();
    themeObserver.disconnect();
    resizeObserver.disconnect();
    for (const [el, lens] of Array.from(lenses)) {
      lens.filter.remove();
      lens.key = "";
      el.style.removeProperty("--lens");
    }
    lenses.clear();
    defs.remove();
  };
}
