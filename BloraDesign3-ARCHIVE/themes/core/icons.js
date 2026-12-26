/* Blora app icons — one source per app, rendered by every theme ("icon mode").
 *
 * SOURCE (the base plate every new icon has to provide; see icons.html for the spec)
 *   GLYPHS[id] = { accent, base } — two SVG layers on a 64-unit square:
 *     .g-accent  secondary layer, drawn first (underneath)
 *     .g-base    main silhouette, drawn on top; its evenodd cut-outs reveal the accent below
 *     Live area 15–49 (a 34-unit box, centred); strokes use class "s", 3–4.4 units wide.
 *     The tile is NOT part of the source: each mode draws its own tile and corner radius.
 *   APPS[id] = { name, hue, chroma, tone?, tune? }
 *     hue     OKLCH hue of the app colour, chroma a 0–1 factor of each mode's own chroma
 *     tone    'ink' (dark tile) | 'neutral' (grey) | 'spectrum' (multi-colour glyph) — default colour
 *     tune    per-mode overrides of hue / chroma: { paper: { hue: 30 }, 'liquid-frost': { chroma: .7 } }
 *
 *   art     optional hand-made raster artwork (light + dark PNG). A mode may prefer it over its
 *           generated recipe (基础 does); icons without art always get the generated recipe.
 *   PLATES[id] = { l1, l2, l3?, mark? } — the layered plate (trial, painted by the 晶液 modes):
 *           bold shapes stacked back to front, Icon Composer style; see PLATES below.
 *
 * RENDER: render(id) → <span class="app-icon" data-app-icon data-tone [data-art] [data-plate]>
 *   carrying both drawings (.flat and .layered); the mode decides which one shows.
 * MODES: <html data-icon-mode> (or any ancestor) selects the recipe: basic, paper, instrument,
 *   liquid, liquid-clear, liquid-frost — each in skins/<skin>/icons.css, all reading only
 *   --ih / --ic / data-tone, so a new icon needs no per-theme work. A recipe may still add a
 *   per-icon rule ([data-icon-mode="paper"] [data-app-icon="x"]) when the automatic result
 *   needs a nudge.
 * The product's original PNG artwork stays available as the 原图标 comparison mode.
 */
(() => {
  'use strict';
  const ICON_DIR = new URL('../assets/icons/', document.currentScript.src).href;
  const CLASSIC = {
    light: { backups: '2694c397d68d-backups', docker: '46a23c1dd4f8-docker', editor: '704dc165b5d8-editor', extensions: '6790cd8e7416-extensions', files: '0bc77f87d5cc-files', instances: '0b3076bee868-instances', launcher: '0d36074c9fbb-launcher', monitor: '0343b0e811eb-monitor', nodes: '577d1d2c563f-nodes', settings: 'fc29cb5499bd-settings', system: '5bda8229eecf-system', tasks: 'd8c3b4aedb88-tasks', terminal: 'f7a49efb8890-terminal', users: '06b34b510b9e-users' },
    dark: { backups: '90f3e35b9720-backups', docker: 'a128c2c46d6c-docker', editor: '828531b6dad3-editor', extensions: '12c4822bfc71-extensions', files: '568323b5b4f9-files', instances: '538985c45188-instances', launcher: '75d90d98642e-launcher', monitor: '9b6d17c8ac10-monitor', nodes: 'f126dc5dc037-nodes', settings: 'f4e55b39935b-settings', system: '4f8de2b5be07-system', tasks: '3e417349bdd2-tasks', terminal: 'e72856210c27-terminal', users: '2309a9aef9be-users' },
  };

  // Hues sit ~30° apart so dock neighbours never blur together; the olive band (90–130°)
  // is skipped because it turns muddy at icon lightness.
  const APPS = {
    launcher: { name: '应用', hue: 270, chroma: .6, tone: 'spectrum' },
    instances: { name: '实例中心', hue: 258, chroma: 1 },
    files: { name: '文件管理器', hue: 75, chroma: 1 },
    editor: { name: '编辑器', hue: 305, chroma: 1 },
    terminal: { name: '终端', hue: 250, chroma: .14, tone: 'ink' },
    backups: { name: '备份与计划', hue: 172, chroma: 1 },
    monitor: { name: '监控', hue: 40, chroma: 1 },
    tasks: { name: '任务中心', hue: 145, chroma: 1 },
    settings: { name: '设置', hue: 255, chroma: .1, tone: 'neutral' },
    nodes: { name: '节点管理', hue: 200, chroma: 1 },
    users: { name: '用户与权限', hue: 335, chroma: 1 },
    docker: { name: '容器中心', hue: 228, chroma: 1 },
    system: { name: '系统管理', hue: 280, chroma: 1 },
    extensions: { name: '扩展', hue: 5, chroma: 1 },
  };

  /* ---------- Geometry helpers ---------- */
  const n = v => +v.toFixed(2);
  const rr = (x, y, w, h, r) => `M${n(x + r)} ${y}h${n(w - 2 * r)}a${r} ${r} 0 0 1 ${r} ${r}v${n(h - 2 * r)}a${r} ${r} 0 0 1 -${r} ${r}h-${n(w - 2 * r)}a${r} ${r} 0 0 1 -${r} -${r}v-${n(h - 2 * r)}a${r} ${r} 0 0 1 ${r} -${r}z`;
  const circ = (cx, cy, r) => `M${n(cx - r)} ${cy}a${r} ${r} 0 1 0 ${n(2 * r)} 0a${r} ${r} 0 1 0 -${n(2 * r)} 0z`;
  const fill = d => `<path d="${d}"/>`;
  const cut = d => `<path d="${d}" fill-rule="evenodd"/>`;
  const line = (d, w) => `<path class="s" d="${d}" fill="none" stroke-width="${w}" stroke-linecap="round" stroke-linejoin="round"/>`;
  function gear(cx, cy, ro, ri, teeth) {
    const step = Math.PI * 2 / teeth, tip = step * .2, root = step * .3;
    const p = (a, r) => `${n(cx + r * Math.cos(a))} ${n(cy + r * Math.sin(a))}`;
    let d = '';
    for (let i = 0; i < teeth; i++) {
      const a = i * step - Math.PI / 2;
      d += `${i ? 'L' : 'M'}${p(a - root, ri)}L${p(a - tip, ro)}A${ro} ${ro} 0 0 1 ${p(a + tip, ro)}L${p(a + root, ri)}A${ri} ${ri} 0 0 1 ${p(a + step - root, ri)}`;
    }
    return d + 'z';
  }
  const ribs = (x, y) => [4, 7.5, 11].map(dx => rr(x + dx, y + 3.5, 2, 7, 1)).join('');

  /* ---------- Glyphs ---------- */
  const GLYPHS = {
    launcher: {
      accent: fill(rr(34, 15, 15, 15, 4.5)) + fill(rr(15, 34, 15, 15, 4.5)),
      base: fill(rr(15, 15, 15, 15, 4.5)) + fill(circ(41.5, 41.5, 7.5)),
    },
    instances: {
      accent: cut(rr(14, 34, 36, 15, 4.5) + circ(21.5, 41.5, 2.4) + rr(27, 40, 15, 3, 1.5)),
      base: cut(rr(14, 15, 36, 15, 4.5) + circ(21.5, 22.5, 2.4) + rr(27, 21, 15, 3, 1.5)),
    },
    files: {
      accent: fill('M15 20.5a4.5 4.5 0 0 1 4.5-4.5h7.6a4 4 0 0 1 3 1.3l2.6 2.7h12.3a4.5 4.5 0 0 1 4.5 4.5v6H15z'),
      base: fill(rr(15, 25, 34, 23, 4.5)),
    },
    editor: {
      accent: fill('M38.5 14.6 47.4 23.5H42a3.5 3.5 0 0 1-3.5-3.5z' + rr(20.5, 31.5, 23, 14, 2)),
      base: cut('M20.5 14H36v8.5a4.5 4.5 0 0 0 4.5 4.5H48v18.5a4.5 4.5 0 0 1-4.5 4.5h-23a4.5 4.5 0 0 1-4.5-4.5v-27a4.5 4.5 0 0 1 4.5-4.5z'
        + 'M28 32.5l-6.2 6 6.2 6 2.1-2.2-4-3.8 4-3.8zM36 32.5l6.2 6-6.2 6-2.1-2.2 4-3.8-4-3.8z'),
    },
    terminal: {
      accent: fill(rr(32, 35.4, 11, 4.6, 2)),
      base: cut(rr(14, 16, 36, 32, 6) + 'M21.5 26.2l2.3-2.3 7.3 7.1-7.3 7.1-2.3-2.3 4.9-4.8z' + rr(32.5, 36, 10, 3.4, 1.7)),
    },
    backups: {
      accent: line('M16.96 27.53A16 16 0 1 1 19.74 43.28', 4.4) + fill('M12.6 24.9 22 28.3 14.9 33.2z'),
      base: cut(circ(32, 33, 10.5) + 'M30.6 26h2.8v6.6h5v2.8h-7.8z'),
    },
    monitor: {
      accent: line('M20.5 29.5h5l3-5.5 4.5 10 3.5-7 2 2.5h5', 3),
      base: cut(rr(14, 15, 36, 27, 5) + rr(18, 19, 28, 19, 2.5) + rr(30.5, 41, 3, 5, 0) + rr(25, 45, 14, 3.4, 1.7)),
    },
    tasks: {
      accent: fill(rr(25, 12.5, 14, 7, 2.5) + rr(18.3, 22.7, 12, 9.6, 1.5) + rr(18.3, 34.7, 12, 9.6, 1.5)),
      base: cut(rr(15, 15.5, 34, 34, 5) + 'M18.8 27.4l2-2 2.4 2.4 4.6-4.6 2 2-6.6 6.6z' + rr(32, 26, 12, 3.2, 1.6)
        + 'M18.8 39.4l2-2 2.4 2.4 4.6-4.6 2 2-6.6 6.6z' + rr(32, 38, 12, 3.2, 1.6)),
    },
    settings: {
      accent: fill(circ(32, 32, 6.6)),
      base: cut(gear(32, 32, 17.5, 13, 8) + circ(32, 32, 6)),
    },
    nodes: {
      accent: line('M22 22.5 43.5 26.5M22 22.5 30 43M43.5 26.5 30 43', 3.6),
      base: fill(circ(22, 22.5, 6.3) + circ(43.5, 26.5, 6.3) + circ(30, 43, 6.3)),
    },
    users: {
      accent: fill(circ(41.5, 23, 5.6) + 'M33.5 46c.4-6 4-9.6 8.6-9.6 5.2 0 8.9 3.9 8.9 9.6v1.5H33.5z'),
      base: fill(circ(26.5, 24, 7.2) + 'M13.5 47.5c0-7.4 5.8-12 13-12s13 4.6 13 12V49h-26z'),
    },
    docker: {
      accent: cut(rr(23.5, 16.5, 17, 14, 2.5) + ribs(23.5, 16.5)),
      base: cut(rr(13.5, 33.5, 17, 14, 2.5) + ribs(13.5, 33.5) + rr(33.5, 33.5, 17, 14, 2.5) + ribs(33.5, 33.5)),
    },
    system: {
      accent: line('M26.5 13.5v5M32 13.5v5M37.5 13.5v5M26.5 45.5v5M32 45.5v5M37.5 45.5v5M13.5 26.5h5M13.5 32h5M13.5 37.5h5M45.5 26.5h5M45.5 32h5M45.5 37.5h5', 3) + fill(rr(25.5, 25.5, 13, 13, 2.5)),
      base: cut(rr(20, 20, 24, 24, 4.5) + rr(26, 26, 12, 12, 2.5)),
    },
    extensions: {
      accent: fill(rr(26, 31.5, 11, 11, 2.5)),
      base: cut('M15 26a4 4 0 0 1 4-4h5.6a5 5 0 1 1 9.8 0H40a4 4 0 0 1 4 4v5.6a5 5 0 1 1 0 9.8V47a4 4 0 0 1-4 4H19a4 4 0 0 1-4-4z'
        + 'M30 32.5h3v3h3v3h-3v3h-3v-3h-3v-3h3z'),
    },
  };

  /* ---------- Layered plates (Icon Composer style; the 晶液 modes paint these) ----------
   * Same 64 grid, but drawn the way Apple builds Liquid Glass icons: bold shapes filling ~70%
   * of the tile (10–54), stacked back to front — l1, l2, l3, then mark (small details on top).
   * Each layer is a flat shape; the mode supplies its colours (front layers lighter), a soft
   * top-lit gradient per shape, translucency so overlaps mix, a glow tinted by the layer's own
   * colour, and a faint specular edge. Class "w" = white material (paper, a clock face),
   * "s" = stroke, p1–p4 = the launcher's four colours. */
  function arc(cx, cy, r, w, a0, a1) {   // thick arc, degrees clockwise from 3 o'clock
    const ro = r + w / 2, ri = r - w / 2, rad = a => a * Math.PI / 180;
    const pt = (a, k) => `${n(cx + k * Math.cos(rad(a)))} ${n(cy + k * Math.sin(rad(a)))}`;
    const large = (a1 - a0) % 360 > 180 ? 1 : 0;
    return `M${pt(a0, ro)}A${ro} ${ro} 0 ${large} 1 ${pt(a1, ro)}A${w / 2} ${w / 2} 0 0 1 ${pt(a1, ri)}A${ri} ${ri} 0 ${large} 0 ${pt(a0, ri)}z`;
  }
  function arrowHead(cx, cy, r, a0, half, len) {   // at angle a0 of a ring, pointing anticlockwise
    const t = a0 * Math.PI / 180, ux = Math.cos(t), uy = Math.sin(t), dx = Math.sin(t), dy = -Math.cos(t);
    const p = (k, l) => `${n(cx + ux * (r + k) + dx * l)} ${n(cy + uy * (r + k) + dy * l)}`;
    return `M${p(half, -.6)}L${p(0, len)}L${p(-half, -.6)}z`;
  }
  function spokes(cx, cy, r, w, angles) {
    return angles.map(a => {
      const t = a * Math.PI / 180, dx = Math.cos(t), dy = Math.sin(t), px = -dy * w / 2, py = dx * w / 2;
      return `M${n(cx + px)} ${n(cy + py)}L${n(cx + dx * r + px)} ${n(cy + dy * r + py)}L${n(cx + dx * r - px)} ${n(cy + dy * r - py)}L${n(cx - px)} ${n(cy - py)}z`;
    }).join('');
  }
  const P = (d, cls) => `<path${cls ? ` class="${cls}"` : ''} d="${d}"/>`;
  const PLATES = {
    launcher: {
      l1: P(circ(22.5, 22.5, 11.5), 'p1') + P(circ(41.5, 22.5, 11.5), 'p2'),
      l2: P(circ(22.5, 41.5, 11.5), 'p3') + P(circ(41.5, 41.5, 11.5), 'p4'),
    },
    instances: {
      l2: P(rr(10, 12, 44, 18.5, 6)),
      l3: P(rr(10, 33.5, 44, 18.5, 6)),
      mark: P(circ(18.5, 21.25, 2.7)) + P(rr(25, 19.55, 21, 3.4, 1.7)) + P(circ(18.5, 42.75, 2.7)) + P(rr(25, 41.05, 21, 3.4, 1.7)),
    },
    files: {
      l1: P('M10 19a5 5 0 0 1 5-5h9.6a4 4 0 0 1 3 1.35L30.4 19H49a5 5 0 0 1 5 5v23a5 5 0 0 1-5 5H15a5 5 0 0 1-5-5z'),
      l2: P(rr(15, 21.5, 34, 20, 2.5), 'w'),
      l3: P(rr(10, 28, 44, 24, 5.5)),
    },
    terminal: {
      l1: P(rr(10, 12, 44, 40, 9)),
      l2: P('M18.5 24.6l3.1-3.1 10.3 10-10.3 10-3.1-3.1 7-6.9z', 'w'),
      mark: P(rr(33.5, 37.6, 13, 4.6, 2.3)),
    },
    editor: {
      l1: P(rr(22, 9, 31, 37, 5)),
      l2: P('M16.5 16H35l11 11v22.5a4.5 4.5 0 0 1-4.5 4.5h-25a4.5 4.5 0 0 1-4.5-4.5v-29a4.5 4.5 0 0 1 4.5-4.5z', 'w'),
      l3: P('M35 16v7a4 4 0 0 0 4 4h7z'),
      mark: P('M24.6 33.5l2.4 2.4-4 3.9 4 3.9-2.4 2.4-6.3-6.3z') + P('M33.4 33.5l-2.4 2.4 4 3.9-4 3.9 2.4 2.4 6.3-6.3z'),
    },
    backups: {
      l1: P(arc(32, 32, 19, 5.6, 152, 445) + arrowHead(32, 32, 19, 152, 6.6, 9.5)),
      l2: P(circ(32, 32, 12.5), 'w'),
      mark: P(rr(30.3, 23.5, 3.4, 10.2, 1.7)) + P(rr(30.3, 30.3, 9.4, 3.4, 1.7)),
    },
    monitor: {
      l1: P(rr(10, 12, 44, 40, 9)),
      l2: P('M10 42 19.5 34.5 27.5 38.5 37.5 25.5 45.5 31 54 23.5V43a9 9 0 0 1-9 9H19a9 9 0 0 1-9-9z'),
      mark: '<path class="s w" d="M15 38.5 19.5 34.5 27.5 38.5 37.5 25.5 45.5 31 49.5 27.5" fill="none" stroke-width="3.4" stroke-linecap="round" stroke-linejoin="round"/>',
    },
    tasks: {
      l1: P(rr(18, 10, 35, 37, 6)),
      l2: P(rr(11, 17, 35, 37, 6), 'w'),
      l3: P(rr(25.5, 27, 14.5, 4, 2)) + P(rr(25.5, 40, 14.5, 4, 2)),
      mark: cut(circ(19, 29, 4.8) + 'M16.3 29.1l1.5-1.5 1.1 1.1 2.4-2.4 1.5 1.5-3.9 3.9z') + cut(circ(19, 42, 4.8) + 'M16.3 42.1l1.5-1.5 1.1 1.1 2.4-2.4 1.5 1.5-3.9 3.9z'),
    },
    settings: {
      l1: cut(gear(32, 32, 22.5, 18.6, 12) + circ(32, 32, 12.6)),
      l2: P(circ(32, 32, 12.6)),
      l3: P(circ(32, 32, 5) + spokes(32, 32, 11.2, 3.2, [-90, 30, 150])),
    },
    nodes: {
      l1: line('M19.5 20.5 45.5 26.5 28.5 45.5Z', 4.6),
      l2: P(circ(19.5, 20.5, 8.8)) + P(circ(45.5, 26.5, 8.2)) + P(circ(28.5, 45.5, 8.5)),
      mark: P(circ(19.5, 20.5, 3.4)) + P(circ(45.5, 26.5, 3.2)) + P(circ(28.5, 45.5, 3.3)),
    },
    users: {
      l1: P(circ(42, 21, 7)) + P('M29.5 47.5c0-8.4 5.5-13.5 12.5-13.5S54.5 39.1 54.5 47.5V49a3 3 0 0 1-3 3h-19a3 3 0 0 1-3-3z'),
      l2: P(circ(25, 22.5, 8.6)) + P('M9.5 50c0-9.6 6.9-15.5 15.5-15.5S40.5 40.4 40.5 50v.5a3.5 3.5 0 0 1-3.5 3.5H13a3.5 3.5 0 0 1-3.5-3.5z'),
    },
    docker: {
      l1: P(rr(22, 10.5, 20, 17, 4)),
      l2: P(rr(10, 30.5, 20.5, 20, 4)) + P(rr(33.5, 30.5, 20.5, 20, 4)),
      mark: [26.6, 30.8, 35].map(x => P(rr(x, 14.5, 2.6, 9, 1.3))).join('') + [14.6, 18.9, 23.2, 38.1, 42.4, 46.7].map(x => P(rr(x, 35, 2.6, 11, 1.3))).join(''),
    },
    system: {
      l1: [24, 32, 40].map(i => P(rr(i - 1.9, 10, 3.8, 10, 1.9)) + P(rr(i - 1.9, 44, 3.8, 10, 1.9)) + P(rr(10, i - 1.9, 10, 3.8, 1.9)) + P(rr(44, i - 1.9, 10, 3.8, 1.9))).join(''),
      l2: P(rr(16, 16, 32, 32, 7.5)),
      l3: P(rr(24, 24, 16, 16, 4.5)),
    },
    extensions: {
      l1: P('M16 20h7.6a6 6 0 1 1 11.8 0H42a4 4 0 0 1 4 4v6.6a6 6 0 1 1 0 11.8V49a4 4 0 0 1-4 4H16a4 4 0 0 1-4-4V24a4 4 0 0 1 4-4z'),
      l2: P(rr(18, 26, 22, 21, 4)),
      mark: P(rr(26.8, 30, 4.4, 13, 2.2)) + P(rr(22.5, 34.3, 13, 4.4, 2.2)),
    },
  };

  // Per-mode tuning becomes namespaced custom properties (--t-<mode>-h / -c); each recipe
  // resolves --ih / --ic from them, falling back to the app's own values.
  const tuneVars = a => Object.entries(a.tune || {}).map(([mode, t]) =>
    (t.hue != null ? `;--t-${mode}-h:${t.hue}` : '') + (t.chroma != null ? `;--t-${mode}-c:${t.chroma}` : '')).join('');

  // Each icon carries both drawings; the mode shows one (.flat = GLYPHS, .layered = PLATES).
  // A layered icon's per-shape gradients live inside its own <svg> so their stops inherit the
  // icon's colour variables (--c1…--c3, set by the mode); ids are unique per rendered icon.
  let seq = 0;
  function layered(p) {
    const u = 'ly' + (++seq);
    const grads = [1, 2, 3].map(k => `<linearGradient id="${u}-${k}" x1="0" y1="0" x2="0" y2="1"><stop class="t${k}" offset="0"/><stop class="b${k}" offset="1"/></linearGradient>`).join('');
    const layer = (k, body) => body ? `<g class="L L${k}" style="fill:url(#${u}-${k})">${body}</g>` : '';
    return `<defs>${grads}</defs><g class="layered">${layer(1, p.l1)}${layer(2, p.l2)}${layer(3, p.l3)}${p.mark ? `<g class="L Lm">${p.mark}</g>` : ''}</g>`;
  }
  function render(id, cls = '') {
    const app = APPS[id] ? id : 'launcher';
    const a = APPS[app], g = GLYPHS[app], p = PLATES[app];
    const art = CLASSIC.light[app] ? `;--classic-l:url('${ICON_DIR}${CLASSIC.light[app]}.png');--classic-d:url('${ICON_DIR}${CLASSIC.dark[app]}.png')` : '';
    const style = `--ih0:${a.hue};--ic0:${a.chroma}${tuneVars(a)}${art}`;
    return `<span class="app-icon${cls ? ' ' + cls : ''}" data-app-icon="${app}"${a.tone ? ` data-tone="${a.tone}"` : ''}${art ? ' data-art' : ''}${p ? ' data-plate' : ''} style="${style}" aria-hidden="true"><svg class="app-glyph" viewBox="0 0 64 64" focusable="false" aria-hidden="true"><g class="flat"><g class="g-accent">${g.accent}</g><g class="g-base">${g.base}</g></g>${p ? layered(p) : ''}</svg></span>`;
  }

  // Shared filters for layered plates, in the glyph's 64-unit space (so they scale with the
  // icon). Each layer gets a glow made from its own colour (blurred, darkened, dropped a little —
  // Icon Composer's "chromatic" shadow, cut away under the layer so overlaps stay clean) and a
  // faint specular sliver on the edges facing the top-left light.
  //   #licon-layer        full glow
  //   #licon-layer-soft   lighter glow
  //   #licon-layer-faint  barely-there glow (the default for the 晶液 styles)
  const paints = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  paints.setAttribute('aria-hidden', 'true');
  paints.style.cssText = 'position:absolute;width:0;height:0;overflow:hidden';
  const white = a => `type="matrix" values="0 0 0 0 1  0 0 0 0 1  0 0 0 0 1  0 0 0 ${a} 0"`;
  const layerFilter = (id, { glow = .5, rim = .55, dk = .6 } = {}) => `<filter id="${id}" x="-30%" y="-30%" width="160%" height="170%" color-interpolation-filters="sRGB">`
    + '<feGaussianBlur in="SourceGraphic" stdDeviation="1.8" result="b"/><feOffset in="b" dy="1.6" result="o"/>'
    + `<feColorMatrix in="o" type="matrix" values="${dk} 0 0 0 0  0 ${dk} 0 0 0  0 0 ${dk} 0 0  0 0 0 ${glow} 0" result="g0"/>`
    + '<feComposite in="g0" in2="SourceAlpha" operator="out" result="glow"/>'
    + '<feOffset in="SourceAlpha" dx=".7" dy=".9" result="s1"/><feComposite in="SourceAlpha" in2="s1" operator="out" result="r1"/>'
    + `<feGaussianBlur in="r1" stdDeviation=".3" result="r2"/><feComposite in="r2" in2="SourceAlpha" operator="in" result="r3"/><feColorMatrix in="r3" ${white(rim)} result="hi"/>`
    + '<feMerge><feMergeNode in="glow"/><feMergeNode in="SourceGraphic"/><feMergeNode in="hi"/></feMerge></filter>';
  paints.innerHTML = '<defs>' + layerFilter('licon-layer') + layerFilter('licon-layer-soft', { glow: .3, rim: .35 }) + layerFilter('licon-layer-faint', { glow: .14, rim: .3 }) + '</defs>';
  (document.body || document.documentElement).append(paints);

  const MODES = { basic: '基础', paper: '档案', instrument: '仪表', liquid: '晶液 · 彩色', 'liquid-clear': '晶液 · 透明', 'liquid-frost': '晶液 · 磨砂' };
  window.BloraIcons = { APPS, GLYPHS, PLATES, MODES, render, ids: Object.keys(APPS) };
})();
