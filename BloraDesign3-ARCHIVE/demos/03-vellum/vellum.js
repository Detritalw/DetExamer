/* 03 Vellum — desk collage wallpaper. Colours come from CSS variables
   (--wash-*, --print), so palette and theme switches need no JS. */
(() => {
  'use strict';
  const wall = document.querySelector('.wallpaper');
  if (!wall) return;
  const reg = (x, y) => `<g transform="translate(${x} ${y})"><circle r="11"/><circle r="4.5"/><path d="M-21 0H21M0-21V21"/></g>`;
  const swatches = [.93, .84, .74, .64, .54, .44, .34].map((l, i) =>
    `<rect x="1552" y="${640 + i * 36}" width="16" height="32" style="fill:oklch(${l} calc(var(--chroma) * ${1.1 + (i % 3) * .15}) var(--hue))"/>`).join('');
  wall.insertAdjacentHTML('beforeend', `
  <svg class="vellum-art" viewBox="0 0 1600 1000" preserveAspectRatio="xMidYMid slice" aria-hidden="true" focusable="false">
    <defs>
      <filter id="v-wash" x="-35%" y="-35%" width="170%" height="170%" color-interpolation-filters="sRGB">
        <feTurbulence type="fractalNoise" baseFrequency=".0045 .0065" numOctaves="4" seed="14" result="n"/>
        <feDisplacementMap in="SourceGraphic" in2="n" scale="95" xChannelSelector="R" yChannelSelector="G" result="d"/>
        <feGaussianBlur in="d" stdDeviation="11"/>
      </filter>
      <filter id="v-pencil" x="-2%" y="-10%" width="104%" height="120%">
        <feTurbulence type="fractalNoise" baseFrequency=".8" numOctaves="1" seed="5" result="t"/>
        <feDisplacementMap in="SourceGraphic" in2="t" scale="2.4" xChannelSelector="R" yChannelSelector="G"/>
      </filter>
      <pattern id="v-grid-minor" width="16" height="16" patternUnits="userSpaceOnUse"><path d="M16 0H0V16" fill="none" style="stroke:var(--print)" stroke-width=".55"/></pattern>
      <pattern id="v-grid-major" width="80" height="80" patternUnits="userSpaceOnUse"><path d="M80 0H0V80" fill="none" style="stroke:var(--print)" stroke-width="1"/></pattern>
    </defs>
    <g class="v-washes" filter="url(#v-wash)">
      <ellipse cx="1170" cy="330" rx="350" ry="250" class="v-wash-a"/>
      <ellipse cx="1290" cy="420" rx="170" ry="130" class="v-wash-a v-deep"/>
      <ellipse cx="380" cy="860" rx="470" ry="210" class="v-wash-b"/>
      <circle cx="1460" cy="880" r="150" class="v-wash-c"/>
      <ellipse cx="700" cy="70" rx="260" ry="110" class="v-wash-c v-faint"/>
    </g>
    <g class="v-grid">
      <rect x="64" y="174" width="640" height="400" fill="url(#v-grid-minor)" class="v-grid-minor"/>
      <rect x="64" y="174" width="640" height="400" fill="url(#v-grid-major)" class="v-grid-major"/>
    </g>
    <path class="v-pencil" filter="url(#v-pencil)" d="M-30 742C268 610 512 892 868 668S1356 214 1640 176"/>
    <path class="v-pencil v-thin" filter="url(#v-pencil)" d="M-30 760C280 640 520 910 880 690S1370 240 1640 198"/>
    <text class="v-numeral" x="1488" y="478" text-anchor="end">03</text>
    <g class="v-marks">${reg(40, 150)}${reg(728, 150)}${reg(40, 600)}${reg(728, 600)}${reg(1560, 610)}</g>
    <g class="v-swatches">${swatches}<rect x="1552" y="640" width="16" height="248" class="v-swatch-frame"/></g>
    <g class="v-caption">
      <text x="64" y="904">BLORA PANEL — SHEET 03 / VELLUM 90 g/m²</text>
      <text x="64" y="922">TRANSLUCENCY BY DIFFUSION · NOT BY REFRACTION</text>
      <text x="1536" y="922" text-anchor="end">K 100 · 80 · 60 · 40 · 20</text>
    </g>
  </svg>`);
})();
