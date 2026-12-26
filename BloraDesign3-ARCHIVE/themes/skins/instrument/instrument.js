/* 仪表 Instrument — wallpaper plate (topographic survey + radar) and drag coordinate readout.
 * The wallpaper is static vector art coloured through CSS variables, so palette/theme
 * switches only restyle it; nothing animates behind the glass. */
(() => {
  'use strict';
  const { $, $$ } = window.Blora;
  const W = 1600, H = 1000, STEP = 8;

  // Scalar terrain field: a few gaussian hills plus a gentle ripple.
  const HILLS = [[1290, 280, 250, 1], [1510, 760, 170, .62], [180, 840, 290, .92], [700, 90, 190, .42], [930, 640, 340, .5], [420, 420, 160, .28]];
  const field = (x, y) => {
    let v = 0.06 * Math.sin(x / 92 + y / 141) + 0.04 * Math.sin(y / 67 - x / 210);
    for (const [cx, cy, s, a] of HILLS) v += a * Math.exp(-((x - cx) ** 2 + (y - cy) ** 2) / (2 * s * s));
    return v;
  };

  // Marching squares → one path per contour level.
  function contours(levels) {
    const cols = W / STEP + 1, rows = H / STEP + 1, grid = new Float32Array(cols * rows);
    for (let j = 0; j < rows; j++) for (let i = 0; i < cols; i++) grid[j * cols + i] = field(i * STEP, j * STEP);
    const lerp = (a, b, t) => a + (b - a) * t;
    return levels.map(lv => {
      let d = '';
      for (let j = 0; j < rows - 1; j++) for (let i = 0; i < cols - 1; i++) {
        const a = grid[j * cols + i], b = grid[j * cols + i + 1], c = grid[(j + 1) * cols + i + 1], e = grid[(j + 1) * cols + i];
        const idx = (a > lv) * 8 + (b > lv) * 4 + (c > lv) * 2 + (e > lv);
        if (idx === 0 || idx === 15) continue;
        const x = i * STEP, y = j * STEP;
        const T = [lerp(x, x + STEP, (lv - a) / (b - a)), y];
        const R = [x + STEP, lerp(y, y + STEP, (lv - b) / (c - b))];
        const B = [lerp(x, x + STEP, (lv - e) / (c - e)), y + STEP];
        const L = [x, lerp(y, y + STEP, (lv - a) / (e - a))];
        const segs = { 1: [[L, B]], 2: [[B, R]], 3: [[L, R]], 4: [[T, R]], 5: [[L, T], [B, R]], 6: [[T, B]], 7: [[L, T]], 8: [[L, T]], 9: [[T, B]], 10: [[T, R], [L, B]], 11: [[T, R]], 12: [[L, R]], 13: [[B, R]], 14: [[L, B]] }[idx];
        for (const [p, q] of segs) d += `M${p[0].toFixed(1)} ${p[1].toFixed(1)}L${q[0].toFixed(1)} ${q[1].toFixed(1)}`;
      }
      return d;
    });
  }

  function radar(cx, cy) {
    let s = '';
    for (const r of [70, 140, 210, 280]) s += `<circle class="rd" cx="${cx}" cy="${cy}" r="${r}"/>`;
    for (let deg = 0; deg < 360; deg += 5) {
      const a = deg * Math.PI / 180, r1 = 280, r2 = deg % 30 === 0 ? 268 : 274;
      s += `<line class="rd-tick${deg % 30 === 0 ? ' major' : ''}" x1="${(cx + Math.cos(a) * r1).toFixed(1)}" y1="${(cy + Math.sin(a) * r1).toFixed(1)}" x2="${(cx + Math.cos(a) * r2).toFixed(1)}" y2="${(cy + Math.sin(a) * r2).toFixed(1)}"/>`;
    }
    s += `<line class="rd" x1="${cx - 300}" y1="${cy}" x2="${cx + 300}" y2="${cy}"/><line class="rd" x1="${cx}" y1="${cy - 300}" x2="${cx}" y2="${cy + 300}"/>`;
    s += `<path class="rd-sweep" d="M${cx} ${cy}L${cx + 280} ${cy}A280 280 0 0 0 ${(cx + Math.cos(-0.62) * 280).toFixed(1)} ${(cy + Math.sin(-0.62) * 280).toFixed(1)}Z"/>`;
    s += `<line class="rd-beam" x1="${cx}" y1="${cy}" x2="${cx + 280}" y2="${cy}"/>`;
    s += `<circle class="rd-blip" cx="${cx + 118}" cy="${cy - 52}" r="3.5"/><circle class="rd-blip dim" cx="${cx - 160}" cy="${cy + 96}" r="2.5"/>`;
    for (const [deg, label] of [[0, '090'], [90, '180'], [180, '270'], [270, '000']]) {
      const a = deg * Math.PI / 180;
      s += `<text class="rd-label" x="${(cx + Math.cos(a) * 296).toFixed(1)}" y="${(cy + Math.sin(a) * 296 + 4).toFixed(1)}" text-anchor="middle">${label}</text>`;
    }
    return s;
  }

  function rulers() {
    let s = '';
    for (let y = 80; y <= 940; y += 20) s += `<line class="tick${y % 100 === 0 ? ' major' : ''}" x1="${W - 6}" y1="${y}" x2="${W - (y % 100 === 0 ? 22 : 13)}" y2="${y}"/>`;
    for (let x = 40; x <= W - 40; x += 20) s += `<line class="tick${x % 100 === 0 ? ' major' : ''}" x1="${x}" y1="${H - 6}" x2="${x}" y2="${H - (x % 100 === 0 ? 20 : 12)}"/>`;
    for (let x = 100; x < W; x += 200) s += `<text class="ruler-label" x="${x + 4}" y="${H - 24}">${String(x).padStart(4, '0')}</text>`;
    return s;
  }

  const levels = Array.from({ length: 26 }, (_, i) => -0.05 + i * 0.045);
  const paths = contours(levels).map((d, i) => `<path class="topo${i % 5 === 0 ? ' idx' : ''}" d="${d}"/>`).join('');
  const svg = `<svg class="instr-wp" viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid slice" aria-hidden="true">
    <defs><pattern id="instr-cross" width="200" height="200" patternUnits="userSpaceOnUse"><path class="cross" d="M100 94v12M94 100h12"/></pattern></defs>
    <rect width="${W}" height="${H}" fill="url(#instr-cross)"/>
    <g class="topo-set">${paths}</g>
    <g>${radar(1300, 300)}</g>
    <g>${rulers()}</g>
    <text class="wp-label" x="1300" y="640" text-anchor="middle">AZ 042° · RNG 12.4 KM · SECTOR B-3</text>
    <text class="wp-label dim" x="1300" y="660" text-anchor="middle">N 31°14′02″  E 121°29′07″</text>
    <text class="wp-label dim" x="240" y="${H - 44}">BLORA · 仪表 INSTRUMENT · GRID 16</text>
  </svg>`;
  // Drag readout: the channel code in the window header turns into live coordinates.
  const pad = n => String(Math.max(0, Math.round(n))).padStart(4, '0');
  window.Blora.registerSkin('instrument', {
    mount(scope) {
      $('.wallpaper').insertAdjacentHTML('afterbegin', svg);
      scope.on('window-move', win => {
        const heading = $('.window-heading', win);
        heading.dataset.coords = `X ${pad(win.offsetLeft)} · Y ${pad(win.offsetTop)}`;
      });
      $$('.app-window').forEach(win => { $('.window-heading', win).dataset.channel = win.dataset.window === 'main' ? 'CH·01' : 'CH·02'; });
    },
    unmount() {
      $$('.window-heading').forEach(h => { delete h.dataset.channel; delete h.dataset.coords; });
    },
  });
})();
