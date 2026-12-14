// The room page in Chrome showing the VS Code app of this computer, which gets a separate profile.
// npm run test:laptop, or add -- https://… for the live site. VS Code and Chrome open briefly. VSCODE_CLI can point at an already downloaded VS Code web.
import { spawn, execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const PORT = 8794, CDP = 9398, live = process.argv.find((a) => a.startsWith('https://')), base = live ? new URL(live).origin : 'http://localhost:' + PORT, shots = process.env.SHOTS;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'srl-')), college = path.join(dir, 'college');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(check, what, tries = 120) { for (let i = 0; i < tries; i++) { const v = await check(); if (v) return v; await sleep(250); } throw new Error('Timed out: ' + what); }
// The page would find that one instead, and a test has no business in someone's real files.
for (const p of [43110, 43111, 43112]) if (await fetch(`http://127.0.0.1:${p}/hello`).then(() => true, () => false)) { console.error('Your own VS Code is connected to Study Room. Disconnect it first.'); process.exit(1); }
fs.mkdirSync(college); fs.mkdirSync(path.join(dir, 'data'));
if (process.env.VSCODE_CLI) fs.cpSync(process.env.VSCODE_CLI, path.join(dir, 'data/cli'), { recursive: true });
fs.writeFileSync(path.join(dir, 'settings.json'), '{"workbench.colorTheme":"Default Dark Modern"}');
const PROGRAMS = {
  'Search.java': 'import java.io.*;\npublic class Search { public static void main(String[] a) throws Exception { try (FileWriter w = new FileWriter("java.txt")) { w.write("java " + 6 * 7); } } }\n',
  'sum.cpp': '#include <bits/stdc++.h>\nusing namespace std;\nint main() { ofstream("cpp.txt") << "cpp " << 6 * 7; }\n',
  'plain.c': '#include <stdio.h>\nint main() { FILE *f = fopen("c.txt", "w"); fprintf(f, "c %d", 6 * 7); fclose(f); }\n',
  'hi.py': 'open("py.txt", "w").write(f"py {6 * 7}")\n',
  'hi.js': 'require("fs").writeFileSync("js.txt", `js ${6 * 7}`);\n',
  'hi.ts': 'import fs from "node:fs";\nconst n: number = 42;\nfs.writeFileSync("ts.txt", `ts ${n}`);\n',
};
for (const [f, t] of Object.entries(PROGRAMS)) fs.writeFileSync(path.join(college, f), t);

const app = process.env.VSCODE_APP || '/Applications/Visual Studio Code.app', root = process.cwd();
const env = { ...process.env, T_DIR: dir, T_SITE: base, T_EXT: path.join(os.homedir(), '.vscode/extensions') }; delete env.ELECTRON_RUN_AS_NODE;
const bin = ['Code', 'Electron'].map((n) => path.join(app, 'Contents/MacOS', n)).find((p) => fs.existsSync(p));
const site = live ? null : spawn('node_modules/.bin/wrangler', ['dev', '--port', String(PORT), '--inspector-port', '0'], { stdio: 'ignore', detached: true });
const code = spawn(bin, ['--new-window', '--extensionDevelopmentPath=' + path.join(root, 'extension'), '--extensionTestsPath=' + path.join(root, 'test/laptop.host.cjs'), '--user-data-dir=' + path.join(dir, 'user'), '--extensions-dir=' + path.join(dir, 'ext'), '--disable-workspace-trust', '--skip-welcome', '--skip-release-notes', '--disable-updates'], { env, stdio: 'ignore' });
const codeEnded = new Promise((r) => code.on('exit', r));
// Chrome is told to treat the site as a public address, so its protection of this computer applies like it does on the live site.
const chrome = spawn(process.env.CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', ['--remote-debugging-port=' + CDP, '--user-data-dir=' + path.join(dir, 'chrome'), `--ip-address-space-overrides=127.0.0.1:${PORT}=public,[::1]:${PORT}=public`, '--mute-audio', '--disable-backgrounding-occluded-windows', '--no-first-run', 'about:blank'], { stdio: 'ignore' });
let shot = async () => {}; const problems = [];
try {
  await until(() => fetch(base).then((r) => r.ok, () => false), 'site');
  await until(() => fetch(`http://127.0.0.1:${CDP}/json/version`).then(() => true, () => false), 'Chrome');
  const { webSocketDebuggerUrl } = await (await fetch(`http://127.0.0.1:${CDP}/json/version`)).json();
  const ws = new WebSocket(webSocketDebuggerUrl); await new Promise((r) => { ws.onopen = r; });
  let n = 0; const waiting = new Map(), frames = new Map();
  const call = (method, params = {}, sessionId) => new Promise((r) => { waiting.set(++n, r); ws.send(JSON.stringify({ id: n, method, params, sessionId })); });
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data); waiting.get(m.id)?.(m);
    if (m.method === 'Target.attachedToTarget') { const { sessionId, targetInfo } = m.params; frames.set(sessionId, targetInfo); call('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, sessionId); }
    if (m.method === 'Target.targetInfoChanged') for (const [s, t] of frames) if (t.targetId === m.params.targetInfo.targetId) frames.set(s, m.params.targetInfo);
    if (m.method === 'Page.javascriptDialogOpening') { console.log('info the browser asks: ' + m.params.type); call('Page.handleJavaScriptDialog', { accept: true }, m.sessionId); }
    if (m.method === 'Log.entryAdded' && m.params.entry.level === 'error') problems.push(m.params.entry.text + ' ' + (m.params.entry.url || ''));
    if (m.method === 'Network.loadingFailed') problems.push(JSON.stringify(m.params));
    if (m.method === 'Target.detachedFromTarget') frames.delete(m.params.sessionId);
  };
  await call('Target.setDiscoverTargets', { discover: true });
  for (const p of ['localNetworkAccess', 'localNetwork', 'loopbackNetwork']) await call('Browser.grantPermissions', { origin: base, permissions: [p] }).then((r) => r.error && console.log('info', p, r.error.message));
  const { result: { targetId } } = await call('Target.createTarget', { url: base, newWindow: true, width: 1400, height: 860 });
  const { result: { sessionId: page } } = await call('Target.attachToTarget', { targetId, flatten: true });
  await call('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }, page);
  await call('Page.enable', {}, page); await call('Log.enable', {}, page); await call('Network.enable', {}, page);
  await call('Emulation.setFocusEmulationEnabled', { enabled: true }, page);
  const run = async (expression, s) => { const { result, error } = await call('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true }, s); if (error || result.exceptionDetails) throw new Error(error?.message || result.exceptionDetails.exception?.description); return result.result.value; };
  const js = (e) => run(e, page);
  shot = async (name) => { if (shots) fs.writeFileSync(path.join(shots, name + '.png'), Buffer.from((await call('Page.captureScreenshot', {}, page)).result.data, 'base64')); };
  await until(() => js(`document.readyState==='complete'&&typeof showJoin==='function'`), 'page');
  await js(`$('name').value='Virat';$('nocam').click()`); await sleep(1500);
  await js(`$('laptop').click()`); await sleep(1500); await shot('setup');
  await until(() => { if (fs.existsSync(path.join(dir, 'failed'))) throw new Error(fs.readFileSync(path.join(dir, 'failed'), 'utf8')); return fs.existsSync(path.join(dir, 'ready')); }, 'VS Code to get ready', 1600);
  const port = fs.readFileSync(path.join(dir, 'ready'), 'utf8'), at = 'http://127.0.0.1:' + port;

  assert.equal((await fetch(at + '/hello', { headers: { origin: 'https://evil.example' } })).status, 403);
  assert.equal((await fetch(at + '/hello')).status, 403); assert.equal((await fetch(at + '/')).status, 403);
  const { url } = await (await fetch(at + '/hello', { headers: { origin: base } })).json();
  assert.equal((await fetch(url, { headers: { origin: 'https://evil.example' } })).status, 403);
  assert.equal((await fetch(url, { headers: { 'sec-fetch-site': 'cross-site', 'sec-fetch-dest': 'empty' } })).status, 403);
  const policy = (await fetch(url)).headers.get('content-security-policy'); assert.match(policy, new RegExp(`frame-ancestors 'self' ${base}$`));
  const inner = execFileSync('sh', ['-c', `ps ax -o command | grep -F '${dir}/data' | grep -o -- '--port [0-9]*' | head -1`]).toString().trim().split(' ')[1];
  for (const p of ['/', '/?folder=/', new URL(url).pathname]) assert([403, 404].includes((await fetch(`http://127.0.0.1:${inner}${p}`)).status), 'no answer without the token: ' + p);
  console.log('ok  only the study room site can reach it');

  await until(() => js(`codeFrom==='laptop'`), 'page to find VS Code; ' + await js(`$('setupText').textContent`));
  const frame = await until(() => [...frames].find(([, t]) => t.url.startsWith(at))?.[0], 'VS Code frame', 240);
  const vs = (e) => run(e, frame);
  await until(() => vs(`[...document.querySelectorAll('.explorer-folders-view .monaco-list-row')].some(x=>x.textContent.includes('Search.java'))`), 'files in VS Code', 320);
  await sleep(3000); await shot('laptop');
  console.log('ok  the VS Code of this computer is in the page, with the real folder');
  const click = async (selector, double) => {
    const [x, y] = await vs(`(()=>{const r=(${selector}).getBoundingClientRect();return [r.x+r.width/2,r.y+r.height/2]})()`);
    for (const c of double ? [1, 2] : [1]) for (const type of ['mousePressed', 'mouseReleased']) await call('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: c }, frame);
  };
  for (const [file, out, want] of [['Search.java', 'java', 'java 42'], ['sum.cpp', 'cpp', 'cpp 42'], ['plain.c', 'c', 'c 42'], ['hi.py', 'py', 'py 42'], ['hi.js', 'js', 'js 42'], ['hi.ts', 'ts', 'ts 42']]) {
    const row = `[...document.querySelectorAll('.explorer-folders-view .monaco-list-row')].find(x=>x.textContent.trim()==='${file}')`;
    await until(async () => { await click(row, true); await sleep(900); return vs(`!!document.querySelector('.tab.active')?.textContent.includes('${file}')`); }, file + ' to open', 8); // the list can move while it loads
    const play = `[...document.querySelectorAll('.editor-actions .action-label')].find(x=>/^Run This File/.test(x.getAttribute('aria-label')||''))`;
    await until(() => vs(`document.querySelector('.tab.active')?.textContent.includes('${file}')&&!!${play}`), file + ' play button'); await sleep(500);
    await vs(`${play}.click()`);
    if (file === 'Search.java') { // VS Code asks once for each folder
      const trust = `[...document.querySelectorAll('.monaco-dialog-box .monaco-button')].find(b=>/trust|yes/i.test(b.textContent)&&!/don|manage|cancel/i.test(b.textContent))`;
      await until(() => vs(`!!${trust}`), 'trust question', 60); await shot('trust'); assert(!fs.existsSync(path.join(college, 'java.txt'))); await vs(`${trust}.click()`);
      await sleep(6000); if (!fs.existsSync(path.join(college, 'java.txt'))) { console.log('info needs a second press after trusting'); await until(() => vs(`!!${play}`), 'play again'); await vs(`${play}.click()`); }
    }
    const made = path.join(college, out + '.txt');
    await until(() => fs.existsSync(made) && fs.readFileSync(made, 'utf8') === want, file + ' to run', 80);
    console.log('ok  runs ' + file); await sleep(800);
  }
  await shot('laptop-run');
  await click(`document.querySelector('.editor-instance .view-lines')`); await call('Input.insertText', { text: '// from the room ' }, frame); await sleep(300);
  for (const type of ['rawKeyDown', 'keyUp']) await call('Input.dispatchKeyEvent', { type, key: 's', code: 'KeyS', windowsVirtualKeyCode: 83, modifiers: process.platform === 'darwin' ? 4 : 2 }, frame);
  await until(() => fs.readFileSync(path.join(college, 'hi.ts'), 'utf8').includes('from the room'), 'typed code in the real file');
  console.log('ok  typed code is in the real file on this computer');
  await js('window.old=true;setTimeout(()=>location.reload())'); await until(() => js(`!window.old&&typeof showJoin==='function'&&document.readyState==='complete'`), 'page again');
  await js(`$('nocam').click()`); await until(() => js(`codeFrom==='laptop'`), 'automatic connection'); console.log('ok  connects by itself next time');
  fs.writeFileSync(path.join(dir, 'stop'), ''); await until(() => fetch(at).then(() => false, () => true), 'VS Code to stop');
  await until(() => js(`!$('setup').hidden`), 'page to notice'); await shot('closed');
  await sleep(1500); assert.equal(execFileSync('sh', ['-c', `ps ax -o command | grep -F '${dir}/data' | grep -v grep | wc -l`]).toString().trim(), '0');
  console.log('ok  closing VS Code is noticed and leaves nothing running\nLAPTOP TEST PASSED');
} catch (e) { console.error('FAILED:', e.message, problems.filter((x) => !/hello|youtube|google|CONNECTION_REFUSED/.test(x)).slice(0, 8)); await shot('laptop-fail'); process.exitCode = 1; } finally {
  fs.writeFileSync(path.join(dir, 'stop'), ''); await Promise.race([codeEnded, sleep(6000)]); code.kill(); chrome.kill(); try { if (site) process.kill(-site.pid); } catch {}
  await sleep(800); if (!process.exitCode) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); else console.log('kept', dir); process.exit();
}
