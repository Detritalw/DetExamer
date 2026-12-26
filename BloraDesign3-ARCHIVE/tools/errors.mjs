// Load each URL and report uncaught exceptions / console errors. node tools/errors.mjs url...
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
const port = 9500 + Math.floor(Math.random() * 100);
const ch = spawn('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', ['--headless=new', `--remote-debugging-port=${port}`, `--user-data-dir=${mkdtempSync('/tmp/cdp-err-')}`, '--window-size=1440,900', 'about:blank'], { stdio: 'ignore' });
const sleep = ms => new Promise(r => setTimeout(r, ms));
let t = [];
for (let i = 0; i < 60 && !t.length; i++) { try { t = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).filter(x => x.type === 'page'); } catch {} await sleep(100); }
const ws = new WebSocket(t[0].webSocketDebuggerUrl);
await new Promise(r => ws.addEventListener('open', r, { once: true }));
let id = 0; const pending = new Map(); const errs = [];
ws.addEventListener('message', e => { const m = JSON.parse(e.data); if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
  if (m.method === 'Runtime.exceptionThrown') errs.push('EXC ' + (m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text));
  if (m.method === 'Runtime.consoleAPICalled' && ['error', 'warning'].includes(m.params.type)) errs.push(m.params.type + ' ' + m.params.args.map(a => a.value ?? a.description).join(' '));
  if (m.method === 'Log.entryAdded' && m.params.entry.level === 'error') errs.push('LOG ' + m.params.entry.text + ' ' + (m.params.entry.url || '')); });
const send = (method, params = {}) => new Promise(r => { const i = ++id; pending.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
await send('Runtime.enable'); await send('Log.enable'); await send('Page.enable');
for (const url of process.argv.slice(2)) {
  errs.length = 0;
  await send('Page.navigate', { url }); await sleep(1800);
  console.log((errs.length ? 'FAIL ' : 'ok   ') + url.replace(/^.*demos\//, ''), errs.join(' | '));
}
ws.close(); ch.kill();
