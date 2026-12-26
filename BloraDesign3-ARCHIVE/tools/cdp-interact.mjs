// Drive real pointer input through CDP and capture screenshots along the way.
// node tools/cdp-interact.mjs <url> '<json steps>' [WxH[@dpr]]
// steps: [{"move":[x,y]}, {"down":[x,y]}, {"up":[x,y]}, {"drag":[x1,y1,x2,y2,steps]},
//         {"click":[x,y]}, {"key":"Tab"|"Shift+Tab"|"ArrowDown"…}, {"js":"code"}, {"wait":ms}, {"shot":"/tmp/out.png"}]
import { spawn } from 'node:child_process';
import { writeFileSync, mkdtempSync } from 'node:fs';
const [url, stepsJson, size = '1440x900'] = process.argv.slice(2);
const [dims, dpr = '1'] = size.split('@');
const [W, H] = dims.split('x').map(Number);
const steps = JSON.parse(stepsJson);
const port = 9700 + Math.floor(Math.random() * 200);
const ch = spawn('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', ['--headless=new', `--remote-debugging-port=${port}`, `--user-data-dir=${mkdtempSync('/tmp/cdp-prof-')}`, '--hide-scrollbars', `--window-size=${W},${H}`, 'about:blank'], { stdio: 'ignore' });
const sleep = ms => new Promise(r => setTimeout(r, ms));
let targets = [];
for (let i = 0; i < 60 && !targets.length; i++) { try { targets = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).filter(t => t.type === 'page'); } catch {} await sleep(100); }
const ws = new WebSocket(targets[0].webSocketDebuggerUrl);
await new Promise(r => ws.addEventListener('open', r, { once: true }));
let id = 0; const pending = new Map();
ws.addEventListener('message', e => { const m = JSON.parse(e.data); if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } });
const send = (method, params = {}) => new Promise(r => { const i = ++id; pending.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
const mouse = (type, x, y, buttons = 0) => send('Input.dispatchMouseEvent', { type, x, y, button: type === 'mouseMoved' && !buttons ? 'none' : 'left', buttons, clickCount: type === 'mouseMoved' ? 0 : 1 });
await send('Emulation.setDeviceMetricsOverride', { width: W, height: H, deviceScaleFactor: +dpr, mobile: false });
await send('Page.enable');
await send('Page.navigate', { url });
await sleep(1200);
for (const s of steps) {
  if (s.move) await mouse('mouseMoved', ...s.move);
  if (s.down) { await mouse('mouseMoved', ...s.down); await mouse('mousePressed', ...s.down, 1); }
  if (s.up) await mouse('mouseReleased', ...s.up);
  if (s.click) { await mouse('mouseMoved', ...s.click); await mouse('mousePressed', ...s.click, 1); await mouse('mouseReleased', ...s.click); }
  if (s.drag) {
    const [x1, y1, x2, y2, n = 12] = s.drag;
    await mouse('mouseMoved', x1, y1); await mouse('mousePressed', x1, y1, 1);
    for (let i = 1; i <= n; i++) { await mouse('mouseMoved', x1 + (x2 - x1) * i / n, y1 + (y2 - y1) * i / n, 1); await sleep(16); }
    await mouse('mouseReleased', x2, y2);
  }
  if (s.key) {
    const shift = s.key.startsWith('Shift+'), key = shift ? s.key.slice(6) : s.key;
    const codes = { Tab: 9, Enter: 13, Escape: 27, ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40, ' ': 32 };
    const base = { key, code: key === ' ' ? 'Space' : key, windowsVirtualKeyCode: codes[key] || key.toUpperCase().charCodeAt(0), modifiers: shift ? 8 : 0 };
    await send('Input.dispatchKeyEvent', { type: 'keyDown', ...base });
    await send('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
    await sleep(60);
  }
  if (s.js) { const r = await send('Runtime.evaluate', { expression: s.js, returnByValue: true, awaitPromise: true }); console.log('js:', JSON.stringify(r.result?.result?.value)); }
  if (s.wait) await sleep(s.wait);
  if (s.shot) { const r = await send('Page.captureScreenshot', { format: 'png' }); writeFileSync(s.shot, Buffer.from(r.result.data, 'base64')); console.log(s.shot); }
}
ws.close(); ch.kill();
