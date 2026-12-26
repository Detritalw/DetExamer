// node cdp.mjs <url> <out.png> [js-to-run] [clipX,clipY,clipW,clipH] [scale]
import { spawn } from 'node:child_process';
import { writeFileSync, mkdtempSync } from 'node:fs';
const [url, out, js = '', clip = '', scale = '1'] = process.argv.slice(2);
const port = 9300 + Math.floor(Math.random() * 400);
const dir = mkdtempSync('/tmp/cdp-prof-');
const ch = spawn('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', ['--headless=new', `--remote-debugging-port=${port}`, `--user-data-dir=${dir}`, '--hide-scrollbars', '--window-size=1600,1120', 'about:blank'], { stdio: 'ignore' });
const sleep = ms => new Promise(r => setTimeout(r, ms));
let targets;
for (let i = 0; i < 50; i++) { try { targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json(); if (targets.length) break; } catch {} await sleep(100); }
const page = targets.find(t => t.type === 'page');
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise(r => ws.addEventListener('open', r, { once: true }));
let id = 0; const pending = new Map();
ws.addEventListener('message', e => { const m = JSON.parse(e.data); if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } });
const send = (method, params = {}) => new Promise(r => { const i = ++id; pending.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
await send('Emulation.setDeviceMetricsOverride', { width: 1600, height: 1120, deviceScaleFactor: +scale, mobile: false });
await send('Page.enable');
await send('Emulation.setFocusEmulationEnabled', { enabled: true });
await send('Page.navigate', { url });
await sleep(1500);
if (js) { const r = await send("Runtime.evaluate", { expression: `(async()=>{${js}})()`, awaitPromise: true, returnByValue: true }); if (r.result?.exceptionDetails) console.error(JSON.stringify(r.result.exceptionDetails)); else if (r.result?.result?.value !== undefined) console.log("JS:", JSON.stringify(r.result.result.value)); await sleep(500); }
const params = { format: 'png' };
if (clip) { const [x, y, w, h] = clip.split(',').map(Number); params.clip = { x, y, width: w, height: h, scale: 1 }; }
const shot = await send('Page.captureScreenshot', params);
writeFileSync(out, Buffer.from(shot.result.data, 'base64'));
ws.close(); ch.kill();
console.log(out);
