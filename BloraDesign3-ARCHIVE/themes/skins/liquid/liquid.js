/* 晶液 Liquid — behaviour layer (mounted only while the Liquid skin is active).
 *  · Wallpaper: the product's 青灰 composition as inline SVG, coloured by the palette.
 *  · Lens refraction: per-element SVG displacement maps used as backdrop-filter.
 *    Only Chromium renders url() filters inside backdrop-filter; other engines keep
 *    the CSS blur fallback declared in liquid.css.
 *  · Liquid indicators: the selection droplet stretches along its direction of travel.
 * Everything is attached through the skin scope, so switching skins leaves no residue.
 */
(() => {
  'use strict';
  const B = window.Blora, ROOT = document.documentElement, NS = 'http://www.w3.org/2000/svg';
  const LENS = /Chrome\/\d/.test(navigator.userAgent) && !/Firefox\//.test(navigator.userAgent);
  const reduced = () => ROOT.dataset.reduceMotion === 'true' || matchMedia('(prefers-reduced-motion: reduce)').matches;

  /* ---------- Wallpaper: the product's own 青灰 composition (diagonal bands sweeping from the
   * top edge to the bottom-left) for every palette — a palette changes the colours, never the
   * shapes. Flat fills; colours are the --wp-* variables in liquid.css. ---------- */
  const paint = v => `style="fill:var(${v})"`;
  const WALLPAPER = `<svg viewBox="0 0 1800 1200" preserveAspectRatio="xMidYMid slice" aria-hidden="true">
    <rect width="1800" height="1200" ${paint('--wp-bg')}/>
    <path d="M-180-100H1120C997 91 844 230 613 332L-180 686Z" ${paint('--wp-1')}/>
    <path d="M-160 1200V884L514 545C835 384 1021 191 1120-100H1287C1207 255 1008 475 666 664L-160 1121Z" ${paint('--wp-2')}/>
    <path d="M-160 1200V1121L666 664C998 480 1203 260 1287-100H1370C1310 272 1112 537 765 743L-20 1200Z" ${paint('--wp-3')}/>
    <path d="M-160 1200H-20L765 743C1061 567 1246 347 1332 68C1283 398 1080 666 790 850L237 1200Z" ${paint('--wp-4')}/>
    <path d="M237 1200 790 850C983 727 1138 566 1236 374C1170 601 1012 792 817 926L419 1200Z" ${paint('--wp-5')}/>
    <path d="M1800 1200H885C1027 1098 1168 992 1311 909C1477 813 1644 774 1800 779Z" ${paint('--wp-6')}/>
  </svg>`;

  /* ---------- Lens engine ----------
   * bezel = width of the refracting rim; depth = how far (px) the rim samples inward at the
   * very edge, so that much of whatever sits under the edge is pushed out of view — kept
   * small enough that a window behind the dock still shows. disp = per-channel depth factors
   * (R, G, B) for the slight chromatic fringe. Blur stays a light touch: clear, not frosted.
   */
  const PROFILES = {
    window: { bezel: 28, depth: 28, blur: 3, sat: 1.8, bright: 1.02, disp: [1, 1.07, 1.14], res: .5 },
    capsule: { bezel: 16, depth: 16, blur: 1.4, sat: 1.9, bright: 1.03, disp: [1, 1.07, 1.14], res: 1 },
    dock: { bezel: 16, depth: 14, blur: 1.4, sat: 2, bright: 1.04, disp: [1, 1.07, 1.14], res: 1 },
    menu: { bezel: 16, depth: 16, blur: 3, sat: 2, bright: 1.03, disp: [1, 1.07, 1.14], res: 1 },
    panel: { bezel: 26, depth: 24, blur: 3, sat: 1.9, bright: 1.02, disp: [1, 1.07, 1.14], res: .5 },
    toast: { bezel: 16, depth: 16, blur: 3, sat: 2, bright: 1.03, disp: [1, 1.07, 1.14], res: 1 },
    // the droplet's rim while it is dragged: a narrow bezel, no blur, no colour split — only
    // what passes under its edge bends
    rim: { bezel: 7, depth: 3, blur: 0, sat: 1.3, bright: 1.03, disp: null, res: 1 },
  };
  const TARGETS = [
    ['.topbar-group', 'capsule'],
    ['.app-window', 'window'],
    ['.dock-surface', 'dock'],
    ['.menu', 'menu'],
    ['.launcher, .window-dialog', 'panel'],
  ];
  const maps = new Map();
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
        const m = Math.pow(t, 1.6);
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

  // Without disp the lens bends all channels alike: the per-channel split is recombined with
  // screen blends, which assumes an opaque backdrop — inside a window (a translucent backdrop)
  // it would muddy the result.
  function filterMarkup(url, w, h, p) {
    const disp = (k, out) => `<feDisplacementMap in="blur" in2="map" scale="${(2 * p.depth * k).toFixed(2)}" xChannelSelector="R" yChannelSelector="G" result="${out}"/>`;
    const only = (inp, row, out) => `<feColorMatrix in="${inp}" type="matrix" values="${row}" result="${out}"/>`;
    const body = !p.disp ? disp(1, 'disp') : disp(p.disp[0], 'dr') + disp(p.disp[1], 'dg') + disp(p.disp[2], 'db')
      + only('dr', '1 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 1 0', 'r') + only('dg', '0 0 0 0 0 0 1 0 0 0 0 0 0 0 0 0 0 0 1 0', 'g') + only('db', '0 0 0 0 0 0 0 0 0 0 0 0 1 0 0 0 0 0 1 0', 'b')
      + '<feBlend in="r" in2="g" mode="screen" result="rg"/><feBlend in="rg" in2="b" mode="screen" result="disp"/>';
    return `<feGaussianBlur in="SourceGraphic" stdDeviation="${p.blur}" edgeMode="duplicate" result="blur"/>
      <feImage href="${url}" x="0" y="0" width="${w}" height="${h}" preserveAspectRatio="none" result="map"/>
      ${body}
      <feColorMatrix in="disp" type="saturate" values="${p.sat}" result="sat"/>
      <feComponentTransfer in="sat"><feFuncR type="linear" slope="${p.bright}"/><feFuncG type="linear" slope="${p.bright}"/><feFuncB type="linear" slope="${p.bright}"/></feComponentTransfer>`;
  }

  B.registerSkin('liquid', {
    mount(scope) {
      B.$('.wallpaper').innerHTML = WALLPAPER;
      const defs = document.createElementNS(NS, 'svg');
      defs.setAttribute('width', '0'); defs.setAttribute('height', '0'); defs.setAttribute('aria-hidden', 'true');
      defs.style.cssText = 'position:absolute;width:0;height:0;overflow:hidden;pointer-events:none';
      document.body.append(defs);
      const lenses = new Map();

      function updateLens(el) {
        const lens = lenses.get(el);
        if (!lens) return;
        if (!el.isConnected) { lens.filter.remove(); lenses.delete(el); return; }
        const w = el.offsetWidth, h = el.offsetHeight;
        if (!w || !h) return;
        const r = Math.min(parseFloat(getComputedStyle(el).borderTopLeftRadius) || 0, w / 2, h / 2);
        const p = PROFILES[lens.profile];
        const dark = ROOT.dataset.theme === 'dark';
        const key = [w, h, r, dark].join('|');
        if (lens.key === key) return;
        lens.key = key;
        const prof = dark ? { ...p, bright: p.bright * .8 } : p;
        lens.filter.setAttribute('width', w); lens.filter.setAttribute('height', h);
        lens.filter.innerHTML = filterMarkup(displacementMap(w, h, Math.round(r), Math.min(p.bezel, w / 2, h / 2), p.res), w, h, prof);
        el.style.setProperty('--lens', `url(#${lens.filter.id})`);
      }

      const resizeObserver = scope.observe(new ResizeObserver(entries => entries.forEach(e => updateLens(e.target))));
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
      B.$$('.app-toast').forEach(card => register(card, 'toast'));
      scope.on('toast', card => register(card, 'toast'));
      // When a floating layer opens: register it with the lens engine if not already tracked,
      // then invalidate its map (size/radius may have changed) so the next frame rebuilds it.
      scope.on('layer', ({ el, open }) => {
        if (open) {
          // Register the element itself if it's a glass surface (has .menu, .window-dialog, etc.)
          if (!lenses.has(el) && el.matches('.menu, .window-dialog, .launcher')) {
            register(el, el.classList.contains('window-dialog') ? 'panel' : 'menu');
          }
          // Also update any registered children inside the layer (e.g. .window-dialog inside dialog-layer)
          el.querySelectorAll && lenses.forEach((_, child) => {
            if (el.contains(child)) { lenses.get(child).key = ''; requestAnimationFrame(() => updateLens(child)); }
          });
          if (lenses.has(el)) {
            requestAnimationFrame(() => { lenses.get(el).key = ''; updateLens(el); });
          }
        }
      });
      scope.on('window-show', win => updateLens(win));
      scope.on('appearance', () => lenses.forEach((_, el) => updateLens(el)));
      // Toast removal: drop their filters.
      scope.observe(new MutationObserver(() => lenses.forEach((l, el) => { if (!el.isConnected) { l.filter.remove(); lenses.delete(el); } })))
        .observe(B.$('#toast-stack'), { childList: true });

      /* Liquid indicators */
      const last = new WeakMap();
      const indicatorObserver = scope.observe(new MutationObserver(records => records.forEach(({ target: box }) => {
        const x = parseFloat(box.style.getPropertyValue('--ind-x')) || 0, y = parseFloat(box.style.getPropertyValue('--ind-y')) || 0;
        const prev = last.get(box);
        last.set(box, { x, y });
        if (!prev || !box.hasAttribute('data-ind-ready') || reduced() || box.classList.contains('ind-drag')) return;
        const dx = x - prev.x, dy = y - prev.y;
        if (Math.abs(dx) < 1 && Math.abs(dy) < 1) return;
        box.classList.remove('ind-moving-x', 'ind-moving-y');
        void box.offsetWidth;
        box.classList.add(Math.abs(dx) >= Math.abs(dy) ? 'ind-moving-x' : 'ind-moving-y');
        clearTimeout(box.liquidTimer);
        box.liquidTimer = setTimeout(() => box.classList.remove('ind-moving-x', 'ind-moving-y'), 210);
        box.classList.add('ind-bloom');   // the droplet lifts a little while it travels
        clearTimeout(box.bloomTimer);
        box.bloomTimer = setTimeout(() => box.classList.remove('ind-bloom'), 360);   // through the ~150ms crossing and the settle
      })));
      B.$$('[data-indicator]').forEach(box => {
        last.set(box, { x: parseFloat(box.style.getPropertyValue('--ind-x')) || 0, y: parseFloat(box.style.getPropertyValue('--ind-y')) || 0 });
        indicatorObserver.observe(box, { attributes: true, attributeFilter: ['style'] });
        // The rim: a clear copy of the droplet's outline that sits ABOVE the labels; while the
        // droplet is dragged it refracts whatever passes under its edge (the droplet itself keeps
        // its look).
        const rim = document.createElement('span');
        rim.className = 'ind-rim';
        rim.setAttribute('aria-hidden', 'true');
        box.append(rim);
        register(rim, 'rim');
      });

      /* Dragging the droplet: press any item and drag — the droplet follows the pointer along the
       * list (its size blending between the items it is between), stretches with speed, and on
       * release settles on the nearest item and selects it. A plain click still just selects. */
      const ITEMS = ':scope > :not(.indicator):not(.ind-rim):not(.view-tab-add)';
      let drag = null, swallowClick = false;
      const geometry = el => ({ x: el.offsetLeft, y: el.offsetTop, w: el.offsetWidth, h: el.offsetHeight });
      scope.listen(document, 'pointerdown', e => {
        if (e.button !== 0) return;
        const box = e.target.closest('[data-indicator]');
        if (!box || e.target.closest('.view-tab-close, .view-tab-add')) return;
        const items = [...box.querySelectorAll(ITEMS)].filter(el => el.offsetWidth);
        if (items.length < 2 || !items.some(el => el.contains(e.target))) return;
        drag = { box, items, id: e.pointerId, x0: e.clientX, y0: e.clientY, vertical: box.classList.contains('sidebar-list'), active: false, v: 0 };
      });
      scope.listen(document, 'pointermove', e => {
        if (!drag || e.pointerId !== drag.id) return;
        const { box, items, vertical } = drag;
        if (!drag.active) {
          if (Math.abs(vertical ? e.clientY - drag.y0 : e.clientX - drag.x0) < 5) return;
          drag.active = true;
          drag.geo = items.map(geometry);
          drag.centres = drag.geo.map(g => vertical ? g.y + g.h / 2 : g.x + g.w / 2);
          box.classList.remove('ind-moving-x', 'ind-moving-y');
          box.classList.add('ind-drag');
          getSelection()?.removeAllRanges();
        }
        e.preventDefault();
        const r = box.getBoundingClientRect(), { geo, centres } = drag;
        const p = vertical ? e.clientY - r.top - box.clientTop : e.clientX - r.left - box.clientLeft;
        const c = Math.min(Math.max(p, centres[0]), centres[centres.length - 1]);
        let i = 0;
        while (i < centres.length - 2 && c > centres[i + 1]) i++;
        const f = (c - centres[i]) / (centres[i + 1] - centres[i] || 1), a = geo[i], b = geo[i + 1];
        const mix = k => a[k] + (b[k] - a[k]) * f, w = mix('w'), h = mix('h');
        box.style.setProperty('--ind-w', w + 'px');
        box.style.setProperty('--ind-h', h + 'px');
        box.style.setProperty('--ind-x', (vertical ? mix('x') : c - w / 2) + 'px');
        box.style.setProperty('--ind-y', (vertical ? c - h / 2 : mix('y')) + 'px');
        // speed → a little stretch along the travel axis, a little squeeze across it
        const now = performance.now();
        if (drag.t) drag.v = drag.v * .6 + (c - drag.c) / Math.max(8, now - drag.t) * .4;
        drag.c = c; drag.t = now;
        const k = reduced() ? 0 : Math.min(Math.abs(drag.v) * .1, .12);
        box.style.setProperty('--ind-along', 1 + k);
        box.style.setProperty('--ind-across', 1 - k * .5);
      });
      const endDrag = e => {
        if (!drag || e.pointerId !== drag.id) return;
        const { box, items, active, centres, c } = drag;
        drag = null;
        if (!active) return;
        box.classList.remove('ind-drag');
        box.style.removeProperty('--ind-along');
        box.style.removeProperty('--ind-across');
        let n = 0;
        centres.forEach((v, j) => { if (Math.abs(v - c) < Math.abs(centres[n] - c)) n = j; });
        const target = items[n];
        swallowClick = true;   // the click the browser fires after this pointerup is not a choice
        setTimeout(() => {
          swallowClick = false;
          if (!target.matches('.selected, [aria-pressed="true"]')) (target.querySelector(':scope > .view-tab-button') || target).click();
          B.updateIndicators();
        });
      };
      scope.listen(document, 'pointerup', endDrag);
      scope.listen(document, 'pointercancel', endDrag);
      scope.listen(document, 'click', e => { if (swallowClick) { e.stopPropagation(); e.preventDefault(); } }, true);

      scope.cleanup(() => {
        defs.remove();
        B.$$('[style*="--lens"]').forEach(el => el.style.removeProperty('--lens'));
        B.$$('.ind-moving-x, .ind-moving-y, .ind-bloom, .ind-drag').forEach(el => el.classList.remove('ind-moving-x', 'ind-moving-y', 'ind-bloom', 'ind-drag'));
        B.$$('.ind-rim').forEach(el => el.remove());
      });
    },
  });
})();
