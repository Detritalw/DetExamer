/* 01 液态透镜 Liquid Lens — behaviour layer.
 *  · Palette-driven wallpaper (inline SVG, colours come from CSS variables).
 *  · Lens refraction: per-element SVG displacement maps used as backdrop-filter.
 *    Only Chromium renders url() filters inside backdrop-filter; other engines keep
 *    the CSS blur fallback declared in liquid.css.
 *  · Pointer-lit rims: each glass element gets --la (light angle) and --lp (proximity).
 *  · Liquid indicators: the selection droplet stretches along its direction of travel.
 */
(() => {
  'use strict';
  const B = window.Blora, ROOT = document.documentElement, NS = 'http://www.w3.org/2000/svg';
  const LENS = /Chrome\/\d/.test(navigator.userAgent) && !/Firefox\//.test(navigator.userAgent);
  const reduced = () => ROOT.dataset.reduceMotion === 'true' || matchMedia('(prefers-reduced-motion: reduce)').matches;

  /* ---------- Wallpaper: the product's ribbon composition, re-lit with real colour ---------- */
  const s = v => `style="stop-color:var(${v})"`;
  B.$('.wallpaper').innerHTML = `<svg viewBox="0 0 1600 1000" preserveAspectRatio="xMidYMid slice" aria-hidden="true">
    <defs>
      <linearGradient id="lw-bg" x1="0" y1="0" x2="1" y2="1"><stop ${s('--wp-0')}/><stop offset=".55" ${s('--wp-1')}/><stop offset="1" ${s('--wp-2')}/></linearGradient>
      <radialGradient id="lw-a"><stop ${s('--wp-orb-a')}/><stop offset="1" style="stop-color:var(--wp-orb-a);stop-opacity:0"/></radialGradient>
      <radialGradient id="lw-b"><stop ${s('--wp-orb-b')}/><stop offset="1" style="stop-color:var(--wp-orb-b);stop-opacity:0"/></radialGradient>
      <radialGradient id="lw-c"><stop ${s('--wp-orb-c')}/><stop offset="1" style="stop-color:var(--wp-orb-c);stop-opacity:0"/></radialGradient>
      <linearGradient id="lw-rib" x1=".16" y1="0" x2=".87" y2="1"><stop ${s('--wp-rib-0')}/><stop offset=".45" ${s('--wp-rib-1')}/><stop offset=".78" ${s('--wp-rib-2')}/><stop offset="1" ${s('--wp-rib-1')}/></linearGradient>
      <linearGradient id="lw-sheet" x1=".06" y1="0" x2=".88" y2="1"><stop ${s('--wp-sheet-0')}/><stop offset="1" ${s('--wp-sheet-1')}/></linearGradient>
      <linearGradient id="lw-fold" x1="0" y1="0" x2="1" y2=".6"><stop ${s('--wp-fold-0')}/><stop offset="1" ${s('--wp-fold-1')}/></linearGradient>
      <filter id="lw-grain" x="0" y="0" width="100%" height="100%"><feTurbulence type="fractalNoise" baseFrequency=".9" numOctaves="2" stitchTiles="stitch"/><feColorMatrix values="0 0 0 0 .5  0 0 0 0 .5  0 0 0 0 .5  0 0 0 .07 0"/></filter>
    </defs>
    <rect width="1600" height="1000" fill="url(#lw-bg)"/>
    <circle cx="260" cy="760" r="560" fill="url(#lw-a)" opacity=".75"/>
    <circle cx="1350" cy="820" r="620" fill="url(#lw-b)" opacity=".7"/>
    <circle cx="1180" cy="140" r="420" fill="url(#lw-c)" opacity=".8"/>
    <path d="M811-100C728 105 831 244 1040 390C1285 562 1473 765 1218 1015L879 1080C1118 871 1152 710 1001 520C854 334 651 264 686 56L718-100Z" fill="url(#lw-rib)"/>
    <path d="M691-100C596 83 641 237 830 370C1074 542 1220 733 1073 897C1018 957 944 1000 861 1040" fill="none" style="stroke:var(--wp-rib-2)" stroke-opacity=".35" stroke-width="26"/>
    <path d="M-20-20H693C633 94 652 231 842 374C1077 551 1207 724 1082 880C1030 945 930 1006 850 1030H-20Z" fill="url(#lw-sheet)"/>
    <path d="M693-20C633 94 652 231 842 374C1077 551 1207 724 1082 880C1030 945 930 1006 850 1030" fill="none" style="stroke:var(--wp-line)" stroke-width="2.5"/>
    <g fill="none" style="stroke:var(--wp-ring)" stroke-width="1.4">${[70, 120, 175, 235, 300, 370].map(r => `<circle cx="1330" cy="250" r="${r}"/>`).join('')}</g>
    <path d="M-40 1007C210 888 510 794 772 835C1111 888 1280 1072 1640 850V1050H-40Z" fill="url(#lw-fold)"/>
    <path d="M-40 1007C210 888 510 794 772 835C1111 888 1280 1072 1640 850" fill="none" style="stroke:var(--wp-line)" stroke-width="2"/>
    <path d="M-40 960C230 850 520 760 790 800C1120 850 1300 1020 1640 800" fill="none" style="stroke:var(--wp-line)" stroke-opacity=".55" stroke-width="1.2"/>
    <rect width="1600" height="1000" filter="url(#lw-grain)"/>
  </svg>`;

  /* ---------- Lens engine ---------- */
  const PROFILES = {
    window: { bezel: 30, depth: 26, blur: 11, sat: 1, bright: 1, res: .5 },
    thick: { bezel: 30, depth: 26, blur: 11, sat: 1, bright: 1, res: .5 },
    capsule: { bezel: 18, depth: 16, blur: 2, sat: 1, bright: 1, res: 1 },
    dock: { bezel: 28, depth: 24, blur: 1, sat: 1, bright: 1, res: 1 },
    menu: { bezel: 18, depth: 16, blur: 9, sat: 1, bright: 1, res: 1 },
    panel: { bezel: 34, depth: 30, blur: 10, sat: 1, bright: 1, res: .5 },
    toast: { bezel: 18, depth: 16, blur: 7, sat: 1, bright: 1, res: 1 },
  };
  const TARGETS = [
    ['.topbar-group', 'capsule'],
    ['.app-window', 'window'],
    ['.dock-surface', 'dock'],
    ['.menu', 'menu'],
    ['.launcher, .window-dialog', 'panel'],
  ];
  const defs = document.createElementNS(NS, 'svg');
  defs.setAttribute('width', '0'); defs.setAttribute('height', '0'); defs.setAttribute('aria-hidden', 'true');
  defs.style.cssText = 'position:absolute;width:0;height:0;overflow:hidden;pointer-events:none';
  document.body.append(defs);
  const maps = new Map(), lenses = new Map();
  let serial = 0;

  // Displacement map for a rounded rect: inside the bezel, pixels sample inward along
  // the surface normal (R/G = x/y offset around 128), strongest at the very edge.
  function displacementMap(w, h, r, bezel, res) {
    const key = [w, h, r, bezel, res].join('|');
    if (maps.has(key)) return maps.get(key);
    const W = Math.max(2, Math.round(w * res)), H = Math.max(2, Math.round(h * res));
    const c = document.createElement('canvas');
    c.width = W; c.height = H;
    const ctx = c.getContext('2d'), img = ctx.createImageData(W, H), d = img.data;
    const hw = w / 2, hh = h / 2, rr = Math.min(r, hw, hh);
    for (let y = 0; y < H; y++) {
      const py = (y + .5) / res - hh, ay = Math.abs(py), sy = py < 0 ? -1 : 1;
      for (let x = 0; x < W; x++) {
        const px = (x + .5) / res - hw, ax = Math.abs(px), sx = px < 0 ? -1 : 1;
        const qx = ax - (hw - rr), qy = ay - (hh - rr);
        let dist, nx, ny;
        if (qx > 0 && qy > 0) { const L = Math.hypot(qx, qy) || 1; dist = rr - L; nx = qx / L; ny = qy / L; }
        else if (qx > qy) { dist = rr - qx; nx = 1; ny = 0; }
        else { dist = rr - qy; nx = 0; ny = 1; }
        let t = 1 - dist / bezel;
        t = t < 0 ? 0 : t > 1 ? 1 : t;
        const m = (Math.exp(3 * t) - 1) / (Math.exp(3) - 1);
        const i = (y * W + x) * 4;
        d[i] = 128 - sx * nx * m * 127;
        d[i + 1] = 128 - sy * ny * m * 127;
        d[i + 2] = 128; d[i + 3] = 255;
      }
    }
    ctx.putImageData(img, 0, 0);
    const url = c.toDataURL();
    maps.set(key, url);
    return url;
  }

  function filterMarkup(url, w, h, p) {
    const disp = (scale, out, region = '') => `<feDisplacementMap in="blur" in2="map"${region} scale="${scale}" xChannelSelector="R" yChannelSelector="G" result="${out}"/>`;
    const band = Math.max(1, p.bezel);
    const inset = Math.min(band, w / 2, h / 2);
    const regions = [[0, 0, w, inset], [0, h - inset, w, inset], [0, inset, inset, Math.max(0, h - 2 * inset)], [w - inset, inset, inset, Math.max(0, h - 2 * inset)]].filter(([, , rw, rh]) => rw > 0 && rh > 0);
    const edges = regions.map(([x, y, rw, rh], i) => disp((2 * p.depth).toFixed(2), `edge${i}`, ` x="${x}" y="${y}" width="${rw}" height="${rh}"`)).join('');
    return `<feGaussianBlur in="SourceGraphic" stdDeviation="${p.blur}" edgeMode="duplicate" result="blur"/>
      <feImage href="${url}" x="0" y="0" width="${w}" height="${h}" preserveAspectRatio="none" result="map"/>
      ${edges}<feMerge><feMergeNode in="blur"/>${regions.map((_, i) => `<feMergeNode in="edge${i}"/>`).join('')}</feMerge>
      <feGaussianBlur stdDeviation="${(p.blur * .4).toFixed(2)}"/>`;
  }

  function updateLens(el) {
    const lens = lenses.get(el);
    if (!lens) return;
    if (!el.isConnected) { lens.filter.remove(); lenses.delete(el); return; }
    const w = el.offsetWidth, h = el.offsetHeight;
    if (!w || !h) return;
    const r = Math.min(parseFloat(getComputedStyle(el).borderTopLeftRadius) || 0, w / 2, h / 2);
    const profile = lens.profile === 'window' && !el.classList.contains('focused') ? 'thick' : lens.profile;
    const p = PROFILES[profile];
    const dark = ROOT.dataset.theme === 'dark';
    const key = [w, h, r, dark, profile].join('|');
    if (lens.key === key) return;
    lens.key = key;
    const prof = { ...p, blur: profile === 'thick' ? Math.max(p.blur * .5, PROFILES.window.blur * .5 + 4) : p.blur * .5 };
    lens.filter.setAttribute('width', w); lens.filter.setAttribute('height', h);
    lens.filter.innerHTML = filterMarkup(displacementMap(w, h, Math.round(r), Math.min(p.bezel * 1.2, w / 2, h / 2), p.res), w, h, prof);
    el.style.setProperty('--lens', `url(#${lens.filter.id})`);
  }

  const resizeObserver = new ResizeObserver(entries => entries.forEach(e => updateLens(e.target)));
  function register(el, profile) {
    if (!LENS || lenses.has(el)) return;
    const filter = document.createElementNS(NS, 'filter');
    filter.id = 'liquid-lens-' + (++serial);
    for (const [k, v] of Object.entries({ x: 0, y: 0, filterUnits: 'userSpaceOnUse', primitiveUnits: 'userSpaceOnUse', 'color-interpolation-filters': 'sRGB' })) filter.setAttribute(k, v);
    defs.append(filter);
    lenses.set(el, { filter, profile, key: '' });
    resizeObserver.observe(el);
    updateLens(el);
  }
  TARGETS.forEach(([sel, profile]) => B.$$(sel).forEach(el => register(el, profile)));
  B.on('toast', card => register(card, 'toast'));
  B.on('layer', ({ el }) => { if (lenses.has(el)) { lenses.get(el).key = ''; updateLens(el); } lightAll(); });
  B.on('window-show', win => { updateLens(win); lightAll(); });
  B.on('window-focus', win => requestAnimationFrame(() => B.$$('.app-window').forEach(updateLens)));
  B.on('appearance', () => lenses.forEach((_, el) => updateLens(el)));
  // Toast removal: drop their filters.
  new MutationObserver(() => lenses.forEach((l, el) => { if (!el.isConnected) { l.filter.remove(); lenses.delete(el); } }))
    .observe(B.$('#toast-stack'), { childList: true });

  /* ---------- Pointer-lit rims ---------- */
  const LIT = '.topbar-group, .workspace-switch, .app-window, .dock-surface, .menu, .launcher, .app-toast, .window-dialog';
  let px = innerWidth * .3, py = -200, frame = 0;
  function light(el) {
    const r = el.getBoundingClientRect();
    if (!r.width) return;
    const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
    const angle = reduced() ? 135 : Math.atan2(py - cy, px - cx) * 180 / Math.PI - 90;
    const dx = Math.max(r.left - px, 0, px - r.right), dy = Math.max(r.top - py, 0, py - r.bottom);
    el.style.setProperty('--la', angle.toFixed(1) + 'deg');
    el.style.setProperty('--lp', reduced() ? '0' : Math.max(0, 1 - Math.hypot(dx, dy) / 260).toFixed(2));
  }
  function lightAll() { B.$$(LIT).forEach(light); }
  addEventListener('pointermove', e => {
    px = e.clientX; py = e.clientY;
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(lightAll);
  }, { passive: true });
  B.on('window-move', win => light(win));
  B.on('toast', card => requestAnimationFrame(() => light(card)));
  lightAll();

  /* ---------- Liquid indicators ---------- */
  const last = new WeakMap();
  const indicatorObserver = new MutationObserver(records => records.forEach(({ target: box }) => {
    const x = parseFloat(box.style.getPropertyValue('--ind-x')) || 0, y = parseFloat(box.style.getPropertyValue('--ind-y')) || 0;
    const prev = last.get(box);
    last.set(box, { x, y });
    if (!prev || !box.hasAttribute('data-ind-ready') || reduced()) return;
    const dx = x - prev.x, dy = y - prev.y;
    if (Math.abs(dx) < 1 && Math.abs(dy) < 1) return;
    box.classList.remove('ind-moving-x', 'ind-moving-y');
    void box.offsetWidth;
    box.classList.add(Math.abs(dx) >= Math.abs(dy) ? 'ind-moving-x' : 'ind-moving-y');
    clearTimeout(box.liquidTimer);
    box.liquidTimer = setTimeout(() => box.classList.remove('ind-moving-x', 'ind-moving-y'), 210);
  }));
  B.$$('[data-indicator]').forEach(box => indicatorObserver.observe(box, { attributes: true, attributeFilter: ['style'] }));
})();
