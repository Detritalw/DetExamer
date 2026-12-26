/* 基础 Basic — wallpaper only: flat colour steps and hairlines in the palette. Same rules as
 * the theme (no blur, transparency, gradient, glow or texture): four solid discs rising from
 * below the bottom-right corner, three 1px rings carrying the rhythm across the desk.
 * Colours are the --bw-* variables in basic.css, so palette and theme switches need no JS. */
(() => {
  'use strict';
  const [cx, cy] = [1480, 1130];   // shared centre, just below the bottom-right corner
  const disc = (r, v) => `<circle cx="${cx}" cy="${cy}" r="${r}" style="fill:var(${v})"/>`;
  const svg = `<svg class="basic-art" viewBox="0 0 1600 1000" preserveAspectRatio="xMidYMid slice" aria-hidden="true" focusable="false">
    <rect width="1600" height="1000" style="fill:var(--bw-0)"/>
    <g fill="none" style="stroke:var(--bw-line)" stroke-width="1.25">${[1260, 1540, 1820].map(r => `<circle cx="${cx}" cy="${cy}" r="${r}"/>`).join('')}</g>
    ${disc(1000, '--bw-1')}${disc(760, '--bw-2')}${disc(540, '--bw-3')}${disc(330, '--bw-4')}
  </svg>`;
  window.Blora.registerSkin('basic', {
    mount() { document.querySelector('.wallpaper').insertAdjacentHTML('afterbegin', svg); },
  });
})();
