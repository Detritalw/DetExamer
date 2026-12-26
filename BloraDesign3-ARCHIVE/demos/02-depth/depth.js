/* 02 景深 Depth — atmospheric wallpaper (layered ridges, sky, stars), pointer parallax,
 * and the "gaze" highlight that follows the pointer inside interactive surfaces. */
(() => {
  'use strict';
  const { $ } = window.Blora;
  const root = document.documentElement;
  const wall = $('.wallpaper');

  /* ---------- Wallpaper: deterministic ridges via midpoint displacement ---------- */
  const rand = seed => () => ((seed = (seed * 16807) % 2147483647) - 1) / 2147483646;
  function ridge({ seed, y, amp, rough = .54, peak }) {
    const r = rand(seed), N = 128, pts = new Array(N + 1);
    pts[0] = y + (r() - .5) * amp;
    pts[N] = y + (r() - .5) * amp;
    for (let step = N, a = amp; step > 1; step /= 2, a *= rough)
      for (let i = step / 2; i < N; i += step) pts[i] = (pts[i - step / 2] + pts[i + step / 2]) / 2 + (r() - .5) * a;
    if (peak) for (let i = 0; i <= N; i++) pts[i] -= peak.h * Math.exp(-((i / N - peak.x) ** 2) / (2 * peak.w ** 2));
    const x0 = -60, W = 1720;
    return `M${x0} 1000 ` + pts.map((p, i) => `L${(x0 + i * W / N).toFixed(1)} ${p.toFixed(1)}`).join(' ') + ` L${x0 + W} 1000Z`;
  }
  const LAYERS = [
    { seed: 11, y: 610, amp: 150, rough: .56, peak: { x: .7, h: 230, w: .09 }, mist: .55, d: 4 },
    { seed: 23, y: 660, amp: 170, rough: .55, peak: { x: .22, h: 120, w: .13 }, mist: .6, d: 9 },
    { seed: 37, y: 745, amp: 120, rough: .52, peak: { x: .52, h: 60, w: .2 }, mist: .62, d: 15 },
    { seed: 41, y: 830, amp: 90, rough: .5, mist: .5, d: 24 },
    { seed: 59, y: 915, amp: 70, rough: .48, mist: 0, d: 34 },
  ];
  const ridgeSvg = (L, i) => `<svg class="dp-layer dp-ridge dp-r${i + 1}" style="--d:${L.d}" viewBox="0 0 1600 1000" preserveAspectRatio="xMidYMax slice" aria-hidden="true">
    <defs><linearGradient id="dp-mist-${i}" gradientUnits="userSpaceOnUse" x1="0" y1="${L.y - 70}" x2="0" y2="${L.y + 150}"><stop offset="0" class="dp-mist-stop" stop-opacity="0"/><stop offset="1" class="dp-mist-stop" stop-opacity="${L.mist}"/></linearGradient></defs>
    <path class="dp-ridge-fill" d="${ridge(L)}"/>${L.mist ? `<rect x="-60" y="${L.y - 70}" width="1720" height="${1070 - L.y}" fill="url(#dp-mist-${i})"/>` : ''}</svg>`;
  const starRand = rand(7);
  let stars = '';
  for (let i = 0; i < 180; i++) {
    const s = starRand();
    stars += `<circle cx="${(starRand() * 1600).toFixed(1)}" cy="${(starRand() * 640).toFixed(1)}" r="${(.35 + s * s * s * 1.5).toFixed(2)}" opacity="${(.2 + starRand() * .75).toFixed(2)}"/>`;
  }
  wall.innerHTML = `<div class="dp-layer dp-sky" style="--d:1"></div>
    <svg class="dp-layer dp-stars" style="--d:2" viewBox="0 0 1600 1000" preserveAspectRatio="xMidYMax slice" aria-hidden="true">${stars}</svg>
    <div class="dp-layer dp-orb-wrap" style="--d:3"><div class="dp-orb"></div></div>
    ${LAYERS.map(ridgeSvg).join('')}
    <div class="dp-grain"></div>`;

  /* ---------- Pointer: parallax (wallpaper) + gaze (interactive surfaces) ---------- */
  const GAZE = '.btn, .sidebar-item, .instance-rows > .instance-row, .file-row, .menu-item, .dock-item, .launcher-item, .desktop-icon, .view-tab, .view-tab-add, .wc, .topbar-icon, .topbar-logo, .account-trigger, .crumb, .segmented button, .styled-select-trigger, .task-card, .toast-close';
  const reduced = () => root.dataset.reduceMotion === 'true' || matchMedia('(prefers-reduced-motion: reduce)').matches;
  let frame = 0, px = 0, py = 0;
  addEventListener('pointermove', e => {
    const el = e.target.closest?.(GAZE);
    if (el) {
      const r = el.getBoundingClientRect();
      el.style.setProperty('--mx', (e.clientX - r.left).toFixed(0) + 'px');
      el.style.setProperty('--my', (e.clientY - r.top).toFixed(0) + 'px');
    }
    px = e.clientX / innerWidth * 2 - 1;
    py = e.clientY / innerHeight * 2 - 1;
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      const k = reduced() ? 0 : 1;
      wall.style.setProperty('--px', (px * k).toFixed(3));
      wall.style.setProperty('--py', (py * k).toFixed(3));
    });
  }, { passive: true });
})();
