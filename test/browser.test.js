// Two people in real Chrome with fake cameras. Chrome windows open briefly.
// Local: npm run test:browser      Live site: npm run test:browser -- https://…
import { spawn } from 'node:child_process';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const live = process.argv.find((a) => a.startsWith('https://')), shots = process.env.SHOTS;
const PORT = 8792, CDP = 9396, base = live ? new URL(live).origin : 'http://localhost:' + PORT;
const CHROME = process.env.CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(check, what, tries = 100) {
  for (let i = 0; i < tries; i++) { const v = await check(); if (v) return v; await sleep(250); }
  throw new Error('Timed out: ' + what);
}
const startServer = () => spawn('node_modules/.bin/wrangler', ['dev', '--port', String(PORT), '--inspector-port', '0'], { stdio: 'ignore', detached: true });
const stop = (p) => { try { process.kill(-p.pid); } catch {} };
const up = () => fetch(base).then((r) => r.ok, () => false);

async function open(url, width, height) {
  const { webSocketDebuggerUrl } = await (await fetch(`http://127.0.0.1:${CDP}/json/version`)).json();
  const browser = new WebSocket(webSocketDebuggerUrl);
  await new Promise((r) => { browser.onopen = r; });
  const id = await new Promise((r) => {
    browser.onmessage = (e) => { const m = JSON.parse(e.data); if (m.id === 1) r(m.result.targetId); };
    browser.send(JSON.stringify({ id: 2, method: 'Browser.grantPermissions', params: { permissions: ['audioCapture', 'videoCapture', 'clipboardReadWrite', 'clipboardSanitizedWrite'] } }));
    browser.send(JSON.stringify({ id: 1, method: 'Target.createTarget', params: { url, newWindow: true, width, height } }));
  });
  const ws = new WebSocket(`ws://127.0.0.1:${CDP}/devtools/page/${id}`);
  await new Promise((r) => { ws.onopen = r; });
  let n = 0; const waiting = new Map(), errors = [];
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data); waiting.get(m.id)?.(m);
    if (m.method === 'Runtime.exceptionThrown') errors.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text);
    if (m.method === 'Log.entryAdded' && m.params.entry.level === 'error') errors.push(m.params.entry.text);
  };
  const call = (method, params = {}) => new Promise((r) => { waiting.set(++n, r); ws.send(JSON.stringify({ id: n, method, params })); });
  for (const d of ['Runtime', 'Log']) await call(d + '.enable');
  await call('Emulation.setFocusEmulationEnabled', { enabled: true });
  await call('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
  const js = async (expression) => {
    const { result } = await call('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true });
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || 'page error');
    return result.result.value;
  };
  const shot = async (name) => { if (shots) fs.writeFileSync(path.join(shots, name + '.png'), Buffer.from((await call('Page.captureScreenshot')).result.data, 'base64')); };
  await until(() => js(`document.readyState==='complete'&&typeof showJoin==='function'`), 'page');
  return { js, call, shot, errors };
}

let server = live ? null : startServer();
const chrome = spawn(CHROME, ['--remote-debugging-port=' + CDP, '--user-data-dir=' + fs.mkdtempSync(path.join(os.tmpdir(), 'sr-')), '--use-fake-device-for-media-stream', '--auto-select-desktop-capture-source=Study room', '--auto-select-tab-capture-source-by-title=Study room', '--autoplay-policy=no-user-gesture-required', '--mute-audio', '--disable-backgrounding-occluded-windows', '--no-first-run', 'about:blank'], { stdio: 'ignore' });
let a, b;
try {
  await until(up, 'site');
  await until(() => fetch(`http://127.0.0.1:${CDP}/json/version`).then(() => true, () => false), 'Chrome');
  a = await open(base, 1380, 820);
  await a.shot('home');
  await a.js(`$('name').value='Virat';$('go').click()`);
  await until(() => a.js(`state?.members.length===1`), 'room to be created');
  await a.shot('alone');
  await a.js(`$('invite').click()`);
  await until(() => a.js(`$('invite').textContent.includes('copied')`), 'copied');
  const link = await a.js('navigator.clipboard.readText()');
  assert.match(link, /\/#room=[a-z0-9]{20}$/); assert(link.startsWith(base));
  console.log('ok  room created and invite link copied');

  b = await open(link, 1100, 760);
  assert.equal(await b.js(`$('go').textContent`), 'Join with camera');
  await b.shot('invited');
  await b.js(`$('name').value='Aman';$('go').click()`);
  const connected = `[...peers.values()].some(p=>p.pc.connectionState==='connected'&&p.el.querySelector('video').videoWidth>0)`;
  for (const p of [a, b]) await until(() => p.js(connected), 'webcam call');
  console.log('ok  friend joined with the link, webcam call works');

  for (const p of [a, b]) await until(() => p.js('ready'), 'YouTube');
  const apart = async () => {
    const read = (p) => p.js('[Date.now(),player.getCurrentTime(),player.getPlayerState()]');
    for (const p of [a, b]) await until(async () => (await read(p))[2] === 1, 'both playing');
    const x = await Promise.all([read(a), read(b)]); await sleep(1500); const y = await Promise.all([read(a), read(b)]);
    for (const i of [0, 1]) assert(y[i][1] - x[i][1] > 0.8, 'player ' + i + ' is not moving');
    return Math.abs((y[0][1] - y[0][0] / 1000) - (y[1][1] - y[1][0] / 1000));
  };
  const synced = async (what) => { await sleep(4000); const d = await apart(); assert(d < 2, what + ' ' + d); console.log(`ok  ${what}, ${d.toFixed(2)}s apart`); };
  await a.js(`$('play').click()`); await synced('playing together');
  await b.js(`$('seek').value=600;$('seek').onchange()`);
  await until(() => a.js('Math.abs(player.getCurrentTime()-600)<15'), 'seek'); await synced('skipping together');
  await a.shot('room');
  await b.js(`$('link').value='https://youtu.be/kqtD5dpn9C8?t=60';$('change').requestSubmit()`);
  for (const p of [a, b]) await until(() => p.js(`player.getVideoData().video_id==='kqtD5dpn9C8'&&player.getPlayerState()===1`), 'new video');
  await synced('new video for both');

  await a.js(`$('share').click()`);
  await until(() => b.js(`!!document.querySelector('#people .watch')`), 'screen offer; ' + await a.js(`$('note').textContent`));
  assert.equal(await b.js(`$('viewer').hidden`), true); assert.equal(await a.js(`[...peers.values()].some(p=>p.screenSender)`), false);
  await b.js(`document.querySelector('#people .watch').click()`);
  await until(() => b.js(`$('screen').videoWidth>100`), 'screen to arrive'); await sleep(1500);
  await b.shot('watching');
  console.log('ok  screen is shared only after the friend asks');

  if (!live) {
    stop(server); await until(async () => !(await up()), 'server to stop'); await sleep(1500);
    server = startServer(); await until(up, 'server to start again');
  } else await a.js('socket.close()');
  for (const p of [a, b]) await until(() => p.js(`socket?.readyState===1&&state.members.length===2&&${connected}`), 'room to recover', 240);
  assert.equal(await a.js('state.video.id'), 'kqtD5dpn9C8');
  console.log('ok  room, call and video came back after a lost connection');
  await until(() => b.js(`!!document.querySelector('#people .watch')`), 'screen still on offer');
  await a.js(`$('share').click()`); await until(() => b.js(`!document.querySelector('#people .watch')`), 'offer to go');

  if (!await a.js('state.video.playing')) await a.js(`$('play').click()`);
  await a.js(`document.querySelector('[data-set=code]').click()`); await until(() => a.js('player.getPlayerState()===2'), 'own video to pause');
  await a.shot('code'); assert.equal(await b.js('state.video.playing'), true);
  await a.js(`document.querySelector('[data-set=split]').click()`); await until(() => a.js(`!$('choice').hidden||following`), 'choice');
  await a.js(`$('catchup').click()`); await synced('catching up after coding');
  await a.js(`$('seek').value=player.getDuration()-5;$('seek').onchange()`);
  await until(() => a.js(`!state.video.playing`), 'end of the video'); await sleep(3000);
  assert.equal(await a.js('state.video.playing'), false); assert(await a.js('player.getCurrentTime()>player.getDuration()-4'));
  console.log('ok  the end of the lecture stays the end');
  await a.js(`$('float').click()`); await sleep(1500);
  assert(await a.js(`pipWin&&pipWin.getComputedStyle(pipWin.document.querySelector('.cam')).borderRadius==='10px'`)); console.log('ok  webcams stay on top in their own window');
  await a.js('pipWin.close()');

  const wide = `document.documentElement.scrollWidth>innerWidth`;
  await b.call('Emulation.setDeviceMetricsOverride', { width: 390, height: 780, deviceScaleFactor: 2, mobile: true }); await sleep(600);
  assert.equal(await b.js(wide), false); assert(await b.js(`[...document.querySelectorAll('#top button')].every(x=>{const r=x.getBoundingClientRect();return r.width>=30&&r.left>=0&&r.right<=innerWidth&&x.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2))})`), 'top bar fits a phone');
  await b.shot('phone');
  await b.js(`location.reload()`); await until(() => a.js('state.members.length===1'), 'friend to leave');
  console.log('ok  fits a phone, and leaving is noticed at once');
  for (const p of [a, b]) { const own = p.errors.filter((e) => /Content Security|room\.js|Uncaught/.test(e)); assert.deepEqual(own, []); }
  console.log('BROWSER TEST PASSED', base);
} catch (e) {
  console.error('FAILED:', e.message); await a?.shot('fail-a'); await b?.shot('fail-b');
  console.error([...(a?.errors || []), ...(b?.errors || [])].slice(0, 8)); process.exitCode = 1;
} finally { chrome.kill(); if (server) stop(server); await sleep(300); process.exit(); }
