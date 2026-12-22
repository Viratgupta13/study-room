// Two people in real Chrome with fake cameras. Chrome windows open briefly.
// Slow room connection (local only): SLOW=1 npm run test:browser
// Local: npm run test:browser      Live site: npm run test:browser -- https://…
import { spawn } from 'node:child_process';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';

const live = process.argv.find((a) => a.startsWith('https://')), shots = process.env.SHOTS;
const slow = !live && !!process.env.SLOW;
const PORT = 8792, CDP = 9396, base = live ? new URL(live).origin : 'http://localhost:' + (slow ? 8794 : PORT);
const CHROME = process.env.CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(check, what, tries = 100) {
  for (let i = 0; i < tries; i++) { const v = await check(); if (v) return v; await sleep(250); }
  throw new Error('Timed out: ' + what);
}
const saved = fs.mkdtempSync(path.join(os.tmpdir(), 'study-room-')); // fresh daily AI counts each run, kept across the restart below
const startServer = () => spawn('node_modules/.bin/wrangler', ['dev', '--port', String(PORT), '--inspector-port', '0', '--var', 'AI_FAKE:1', '--persist-to', saved], { stdio: 'ignore', detached: true });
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
  const ws = new WebSocket(`ws://127.0.0.1:${CDP}/devtools/page/${id}`); // below: say yes when VS Code makes the browser ask before leaving
  await new Promise((r) => { ws.onopen = r; });
  let n = 0; const waiting = new Map(), errors = [];
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data); waiting.get(m.id)?.(m);
    if (m.method === 'Runtime.exceptionThrown') errors.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text);
    if (m.method === 'Page.javascriptDialogOpening') call('Page.handleJavaScriptDialog', { accept: true });
    if (m.method === 'Log.entryAdded' && m.params.entry.level === 'error') errors.push(m.params.entry.text);
  };
  const call = (method, params = {}) => new Promise((r) => { waiting.set(++n, r); ws.send(JSON.stringify({ id: n, method, params })); });
  for (const d of ['Runtime', 'Log', 'Page']) await call(d + '.enable');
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

// Room messages take 0.25 to 2 s each way, and every third new connection hangs, as seen on a real bad network.
let rooms = 0;
if (slow) net.createServer((near) => {
  const far = net.connect(PORT, 'localhost'); let room = null, last = [0, 0], dead = false; const queue = [[], []];
  const pass = (to, way) => (data) => {
    room ??= data.toString('latin1').startsWith('GET /ws');
    if (room && way === 0 && !last[0]) { dead = ++rooms % 3 === 0; if (dead) console.log('    (this connection hangs)'); }
    if (dead) return;
    if (!room) return to.write(data);
    const at = last[way] = Math.max(last[way], Date.now() + (Math.random() < 0.6 ? 250 : 250 + Math.random() * 1750)); // order is kept
    queue[way].push(data); setTimeout(() => { const next = queue[way].shift(); if (to.writable) to.write(next); }, at - Date.now());
  };
  near.on('data', pass(far, 0)); far.on('data', pass(near, 1));
  for (const [x, y] of [[near, far], [far, near]]) { x.on('error', () => y.destroy()); x.on('close', () => y.destroy()); }
}).listen(8794);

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
  assert(await a.js(`!$('empty').hidden&&document.body.classList.contains('novideo')`), 'a new room asks for a lecture');
  await a.js(`send({type:'video',id:'rfscVS0vtbw',playing:false,pos:0})`); // what pasting a link does, without starting it yet
  await until(() => a.js(`$('empty').hidden&&state.video.id==='rfscVS0vtbw'`), 'lecture picked');
  console.log('ok  a new room starts empty and waits for a lecture');

  const code = (f) => a.js(`(()=>{const d=$('code').contentDocument;return ${f}})()`);
  await until(() => a.js(`!!$('code').contentWindow.codeReady`), 'VS Code', 240);
  await a.js(`$('code').contentWindow.location.reload()`); await sleep(1000); await until(() => a.js(`!!$('code').contentWindow.codeReady`), 'VS Code after an early reload', 240); // before it remembers open files
  await until(() => code(`d.querySelector('.monaco-editor .view-lines')?.innerText.includes('input')`), 'first file');
  const enter = async () => { await a.call('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' }); await a.call('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 }); };
  const typed = async (text) => { await a.call('Input.insertText', { text }); await sleep(500); await enter(); };
  const file = (name, text) => a.js(`(async()=>{const r=await (await navigator.storage.getDirectory()).getDirectoryHandle('my-code');const h=await r.getFileHandle('${name}',{create:true});if(${text === undefined})return (await h.getFile()).text();const w=await h.createWritable();await w.write(${JSON.stringify(text ?? '')});await w.close()})()`);
  const play = `[...d.querySelectorAll('.editor-actions .action-label')].find(x=>/Run Python/.test(x.getAttribute('aria-label')))`;
  const stopButton = play.replace('Run Python', 'Stop Python');
  const run = async () => { await until(() => code(`!!${play}`), 'play button'); await code(`${play}.click()`); await until(() => code(`!!${stopButton}`), 'run to start'); };
  await file('helper.py', 'def double(n):\n    return n * 2\n');
  // Written through a program, so this also proves that files a program writes are kept.
  await file('main.py', 'import helper\nname = input("Name? ")\nopen("out.txt", "w").write(f"{name} {helper.double(21)}")\n');
  await code(`[...d.querySelectorAll('.tab')].length`); await a.js(`$('code').contentWindow.location.reload()`); await sleep(1000);
  await until(() => a.js(`!!$('code').contentWindow.codeReady`), 'VS Code again', 240);
  await until(() => code(`d.querySelector('.monaco-editor .view-lines')?.innerText.includes('helper')`), 'saved file to come back');
  await run(); await until(() => code(`d.querySelector('.xterm-rows')?.innerText.includes('Name?')`), 'Python to ask', 240); await sleep(500); await code(`d.querySelector('.xterm-helper-textarea').focus()`); await typed('Virat');
  // Chrome sometimes loses a key press made by a test; a person would press it again.
  for (let i = 0; i < 3 && !await code(`!!${play}`); i++) { await sleep(3000); if (!await code(`!!${play}`)) { console.log('    (Enter was lost, pressing it again)'); await code(`d.querySelector('.xterm-helper-textarea').focus()`); await enter(); } }
  await until(() => code(`!!${play}`), 'run to finish'); await sleep(800);
  await a.shot('python'); assert.equal(await file('out.txt'), 'Virat 42');
  await file('main.py', 'import numpy\nopen("out.txt", "w").write(str(numpy.arange(5).sum()))\nprint("looping")\nwhile True:\n    print("x")\n');
  await a.js(`$('code').contentWindow.location.reload()`); await sleep(1000);
  await until(() => a.js(`!!$('code').contentWindow.codeReady`), 'VS Code again', 240); await until(() => code(`d.querySelector('.monaco-editor .view-lines')?.innerText.includes('numpy')`), 'new file');
  await run(); await sleep(12000); await a.shot('loop');
  assert(await code(`!!${stopButton}`)); await code(`${stopButton}.click()`); await until(() => code(`!!${play}`), 'endless loop to stop');
  // The folder window itself cannot be clicked by a test, so a stand-in folder is returned from it.
  await a.js(`(async()=>{const d=await (await navigator.storage.getDirectory()).getDirectoryHandle('college',{create:true});await d.getFileHandle('week1.py',{create:true});$('code').contentWindow.showDirectoryPicker=async()=>d;$('folder').click()})()`);
  await until(() => a.js(`$('folder').textContent.includes('Close')`), 'folder to open', 240);
  await until(() => code(`d.querySelector('.explorer-folders-view')?.innerText.includes('week1.py')`), 'files in the folder'); await a.shot('folder');
  await a.js(`$('folder').click()`); await until(() => a.js(`$('folder').textContent.includes('Open')`), 'folder to close', 240);
  await until(() => code(`d.querySelector('.explorer-folders-view')?.innerText.includes('helper.py')`), 'own files again');
  console.log('ok  VS Code is in the page: runs Python, asks for input, saves files, stops an endless loop');

  if (!live) { // the live site would use the real AI and its daily quota
    await a.js(`$('aiOpen').click()`);
    assert(await a.js(`$('stage').getBoundingClientRect().width>=540`), 'code keeps room beside the tutor');
    await until(() => a.js(`$('aiMap').children.length>0`), 'lecture map');
    await a.js(`document.querySelector('#aiChips button').click()`);
    await until(() => a.js(`!!document.querySelector('.msg.ai:not(.wait) .ts')`), 'explanation with a time in it');
    await a.js(`$('aiInput').value='What is slicing?';$('aiForm').requestSubmit()`);
    await until(() => a.js(`document.querySelectorAll('.msg.ai:not(.wait)').length===2`), 'answer to a question');
    await a.js(`document.querySelector('[data-tab=practice]').click();$('aiQuiz').click()`);
    await until(() => a.js(`!!document.querySelector('.opts button')`), 'quiz');
    await a.js(`document.querySelectorAll('.opts button')[1].click()`);
    assert.match(await a.js(`document.querySelector('.score').textContent`), /1 of 1/);
    await a.js(`$('aiExercise').click()`);
    await until(() => code(`[...d.querySelectorAll('.tab')].some(t=>t.textContent.includes('count_vowels.py'))`), 'exercise opened in VS Code');
    const check = `[...document.querySelectorAll('.exercise button')].find(b=>b.textContent==='Check my answer')`;
    await a.js(`${check}.click()`); await until(() => a.js(`document.querySelector('.verdict')?.textContent==='Not yet'`), 'starting code is not an answer');
    await file('count_vowels.py', 'def count_vowels(s):\n    return sum(1 for c in s if c in "aeiou")\n');
    await a.js(`${check}.click()`); await until(() => a.js(`document.querySelector('.verdict')?.textContent==='Correct'`), 'answer checked from VS Code');
    await a.js(`$('aiExercise').click()`);
    await until(() => code(`[...d.querySelectorAll('.tab')].some(t=>t.textContent.includes('count_vowels_2.py'))`), 'second exercise in a new file');
    assert.match(await file('count_vowels.py'), /sum\(1 for/, 'own answer was not overwritten');
    await a.shot('tutor');
    await a.js(`$('aiClose').click()`);
    console.log('ok  AI tutor: explains, answers, quizzes, puts an exercise in VS Code and checks it');
  }

  b = await open(link, 1100, 760);
  assert.equal(await b.js(`$('go').textContent`), 'Join with camera');
  await b.shot('invited');
  await b.js(`$('name').value='Aman';$('go').click()`);
  const connected = `[...peers.values()].some(p=>p.pc.connectionState==='connected'&&p.el.querySelector('video').videoWidth>0)`;
  for (const p of [a, b]) await until(() => p.js(connected), 'webcam call');
  console.log('ok  friend joined with the link, webcam call works');
  for (const p of [a, b]) assert(await p.js(`[...document.querySelectorAll('#cams .cam')].every(c=>c.offsetWidth<=210)`), 'webcams keep their size');
  const drag = async (by) => {
    const [x, y] = await a.js(`(r=>[r.left+r.width/2,r.top+r.height/2])($('camGrip').getBoundingClientRect())`), mouse = (type, dy, buttons) => a.call('Input.dispatchMouseEvent', { type, x, y: y + dy, button: 'left', buttons, clickCount: 1 });
    await mouse('mousePressed', 0, 1); await mouse('mouseMoved', by / 2, 1); await mouse('mouseMoved', by, 1); await mouse('mouseReleased', by, 0);
    return a.js(`[$('player').offsetHeight,$('cams').offsetHeight]`);
  };
  const usual = await a.js(`[$('player').offsetHeight,$('cams').offsetHeight]`), down = await drag(60); await a.shot('cams-small'); const back = await drag(-40);
  assert(down[0] > usual[0] + 40 && down[1] < usual[1] - 40, 'dragging down gives the lecture room ' + [usual, down]); assert(back[0] < down[0] && back[1] > down[1], 'and up takes it back');
  await a.js(`$('camGrip').dispatchEvent(new MouseEvent('dblclick'))`); assert.deepEqual(await a.js(`[$('player').offsetHeight,$('cams').offsetHeight]`), usual);
  console.log('ok  the bar above the webcams resizes the lecture');
  await b.js(`$('cam').click();$('mic').click()`);
  const friend = `tileOf(state.members.find(m=>m.name==='Aman').pid)`;
  await until(() => a.js(`${friend}.classList.contains('nocam')&&!${friend}.querySelector('.quiet').hidden&&getComputedStyle(${friend}.querySelector('.face')).display==='block'`), 'face and muted sign for the friend');
  assert(await b.js(`tileOf('me').classList.contains('nocam')&&$('mic').classList.contains('off')`));
  await b.js(`$('cam').click();$('mic').click()`);
  await until(() => a.js(`!${friend}.classList.contains('nocam')&&${friend}.querySelector('.quiet').hidden`), 'camera and mic back');
  console.log('ok  webcams keep their size; camera off shows a face, mute shows a sign, both from buttons on your own picture');

  for (const p of [a, b]) await until(() => p.js('ready'), 'YouTube');
  const apart = async () => {
    const read = (p) => p.js('[Date.now(),player.getCurrentTime(),player.getPlayerState()]');
    for (const p of [a, b]) await until(async () => (await read(p))[2] === 1, 'both playing');
    const x = await Promise.all([read(a), read(b)]); await sleep(1500); const y = await Promise.all([read(a), read(b)]);
    for (const i of [0, 1]) assert(y[i][1] - x[i][1] > 0.8, 'player ' + i + ' is not moving');
    return Math.abs((y[0][1] - y[0][0] / 1000) - (y[1][1] - y[1][0] / 1000));
  };
  const synced = async (what) => { await sleep(slow ? 14000 : 8000); const d = await apart(); assert(d < 0.6, what + ' ' + d); for (const p of [a, b]) await until(() => p.js('player.getPlaybackRate()===1'), 'normal speed', 24); console.log(`ok  ${what}, ${d.toFixed(2)}s apart`); };
  await a.js(`$('play').click()`); await synced('playing together');
  await b.js(`$('seek').value=600;$('seek').onchange()`);
  await until(() => a.js('Math.abs(player.getCurrentTime()-600)<15'), 'seek'); await synced('skipping together');
  const at = (p) => p.js('player.getCurrentTime()'), near = async (want, what) => { for (const p of [a, b]) await until(async () => Math.abs(await at(p) - want()) < 3, what, 120); };
  let from = await at(a); await a.js(`$('fwd10').click()`); await sleep(150); await a.js(`$('fwd10').click()`); await sleep(150); await a.js(`$('fwd10').click()`);
  let t0 = Date.now(); await near(() => from + 30 + (Date.now() - t0) / 1000, '+10 s three times for both');
  from = await at(b); await b.js(`$('back10').click()`); t0 = Date.now(); await near(() => from - 10 + (Date.now() - t0) / 1000, '-10 s for both');
  await synced('10 second skips');
  await b.js('player.seekTo(1500,true)'); t0 = Date.now(); // with YouTube's own bar, inside the video
  await near(() => 1500 + (Date.now() - t0) / 1000, 'skip made in the YouTube player'); await sleep(4000);
  for (const p of [a, b]) assert(Math.abs(await at(p) - 1500 - (Date.now() - t0) / 1000) < 3, 'stayed where the YouTube player moved it');
  await synced('skip made inside the YouTube player sticks');
  // Faster, chosen inside the YouTube player: both play at that speed and nobody is pulled back.
  await b.js('player.setPlaybackRate(1.5)');
  for (const p of [a, b]) await until(() => p.js('state.video.rate===1.5&&player.getPlaybackRate()===1.5'), 'faster for both');
  assert.match(await a.js(`$('told').textContent`), /Aman set the speed to 1\.5x/);
  const backs = `(async()=>{let back=0,last=player.getCurrentTime();for(let i=0;i<60;i++){await new Promise(r=>setTimeout(r,250));const t=player.getCurrentTime();if(t<last-0.1)back++;last=t}return back})()`;
  await sleep(slow ? 12000 : 4000);
  assert.deepEqual(await Promise.all([a.js(backs), b.js(backs)]), [0, 0], 'no words heard twice'); assert(await apart() < 0.9, 'together at 1.5x');
  await b.js(`$('play').click()`); for (const p of [a, b]) await until(() => p.js('player.getPlayerState()===2'), 'pause at 1.5x'); assert(Math.abs(await at(a) - await at(b)) < 1.5);
  await a.js(`$('play').click()`); await sleep(3000); await a.js('player.setPlaybackRate(1)');
  for (const p of [a, b]) await until(() => p.js('state.video.rate===1'), 'normal speed for both');
  await synced('1.5x for both without repeating, and back to 1x');
  await a.js(`$('seek').value=600;$('seek').onchange()`); await near(() => 600, 'back to 10:00');
  const box = await a.js(`(r=>[r.left,r.width,r.top+r.height/2])($('seek').getBoundingClientRect())`);
  await a.call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: box[0] + 9 + (box[1] - 18) / 2, y: box[2] });
  const half = await a.js(`[!$('peek').hidden,$('peek').textContent,fmt(Math.round($('seek').max/2))]`); assert(half[0] && half[1] === half[2], 'time shown under the pointer ' + half);
  console.log('ok  -10 s and +10 s buttons, and the time under the pointer');
  await a.shot('room');
  await b.js(`$('link').value='https://youtu.be/kqtD5dpn9C8?t=60';$('change').requestSubmit()`);
  for (const p of [a, b]) await until(() => p.js(`player.getVideoData()?.video_id==='kqtD5dpn9C8'&&player.getPlayerState()===1`), 'new video');
  await synced('new video for both');

  await b.js(`document.title='Friend'`); // so that the first person shares their own tab
  await a.js(`$('share').click()`);
  await until(() => b.js(`!!document.querySelector('#people .watch')`), 'screen offer; ' + await a.js(`$('note').textContent`));
  assert.equal(await b.js(`$('viewer').hidden`), true); assert.equal(await a.js(`[...peers.values()].some(p=>p.screenSender)`), false);
  await b.js(`document.querySelector('#people .watch').click()`);
  await until(() => b.js(`$('screen').videoWidth>100`), 'screen to arrive'); await sleep(1500);
  await b.shot('watching');
  const shape = await b.js(`$('screen').videoWidth/$('screen').videoHeight`);
  assert(shape < 1.3, 'only VS Code is shared, not the whole wide tab: ' + shape);
  await b.js(`$('viewerStop').click()`); await a.js(`$('share').click()`); await until(() => b.js(`!document.querySelector('#people .watch')`), 'first offer to go');
  await b.js(`document.title='Study room'`); await a.js(`document.title='Mine'`); await a.js(`$('share').click()`); // now another tab
  await until(() => b.js(`!!document.querySelector('#people .watch')`), 'second screen'); await b.js(`document.querySelector('#people .watch').click()`);
  await until(() => b.js(`$('screen').videoWidth>100`), 'other tab to arrive'); await a.js(`document.title='Study room'`);
  console.log('ok  screen is shared only after the friend asks, and sharing this tab shows only VS Code');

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
  await a.js(`window.sameFrame=document.querySelector('#player iframe').contentWindow;document.querySelector('[data-set=code]').click()`); await until(() => a.js(`document.body.dataset.mode==='code'`), 'code'); await synced('video keeps playing while coding');
  const boxes = () => a.js(`['floatBar','player','cams'].map(i=>{const r=$(i).getBoundingClientRect();return [r.left,r.top,r.right,r.bottom].map(Math.round)})`);
  const inside = async () => { const b3 = await boxes(); for (const [l, t, r, d] of b3) assert(l >= 0 && t >= 52 && r <= 1380 && d <= 820 && d - t >= 30, 'floats inside the page ' + b3); assert(b3[0][3] <= b3[1][1] + 1 && b3[1][3] <= b3[2][1] + 1); return b3; };
  const [[l, t]] = await inside(); await a.shot('code');
  const mouse = (type, x, y) => a.call('Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1 });
  await mouse('mousePressed', l + 15, t + 20); for (const d of [50, 200, 300]) await mouse('mouseMoved', l + 15 - d, t + 20 - d / 2); await mouse('mouseReleased', l - 285, t - 130);
  const [[l2]] = await inside(); assert(Math.abs(l - 300 - l2) < 5, 'dragged'); await a.js(`$('floatSize').click()`); await inside(); await a.shot('code-big'); await a.js(`$('floatSize').click()`);
  await a.js(`$('floatPlay').click()`); for (const p of [a, b]) await until(() => p.js('player.getPlayerState()===2'), 'pause for everyone');
  assert.equal(await b.js(`$('told').textContent`), 'Virat paused the video for everyone'); assert.equal(await a.js(`$('told').textContent`), 'You paused the video for everyone'); await b.shot('told');
  await sleep(1800); await b.js(`player.playVideo()`); await until(() => a.js('player.getPlayerState()===1'), 'play in the YouTube player'); assert.equal(await a.js(`$('told').textContent`), 'Aman started the video for everyone');
  await a.js(`document.querySelector('[data-set=split]').click()`); await synced('back beside the code'); assert.equal(await a.js(`window.sameFrame===document.querySelector('#player iframe').contentWindow`), true);
  console.log('ok  in Code the video and webcams float, and pausing is for everyone and says who did it');
  // Checkpoints: one saved for later and one started now
  const shown = (p) => p.js(`!$('task').hidden&&$('taskText').textContent`);
  await a.js(`$('seek').value=300;$('seek').onchange()`); await until(() => b.js(`Math.abs(player.getCurrentTime()-303)<5&&player.getPlayerState()===1`), 'near the checkpoint');
  await a.js(`$('pointAdd').click()`); assert(await a.js(`$('pointBox').open&&!$('pointNow').hidden`));
  await a.js(`$('pointSave').click()`); assert.match(await a.js(`$('pointNote').textContent`), /Write what/);
  await a.js(`$('pointText').value='Write a loop that prints 1 to 10';$('pointAt').value='5:99';$('pointAt').oninput();$('pointSave').click()`); assert.match(await a.js(`$('pointNote').textContent`), /12:40/); assert(await a.js(`$('pointNow').hidden`)); await a.shot('point-form');
  await a.js(`$('pointAt').value='5:20';$('pointSave').click()`); await until(() => b.js(`$('pointList').textContent.includes('5:20Write a loop')`), 'saved checkpoint'); assert.equal(await a.js(`$('pointBox').open`), false);
  await until(() => b.js(`$('marks').children.length===1`), 'mark on the timeline'); await b.shot('point-saved');
  for (const p of [a, b]) await until(() => shown(p), 'checkpoint to be reached', 160);
  for (const p of [a, b]) await until(() => p.js(`player.getPlayerState()===2&&Math.abs(player.getCurrentTime()-320)<1.6`), 'pause at the checkpoint');
  await b.js(`document.querySelector('[data-set=code]').click()`); await until(() => b.js(`document.body.dataset.mode==='code'`), 'code with the task'); await sleep(300); await b.js(`$('taskDone').click()`); await until(() => a.js(`$('taskWho').textContent.includes('Aman ✓ done')`), 'friend done');
  const top = (p, id) => p.js(`$('${id}').getBoundingClientRect().top>=$('task').getBoundingClientRect().bottom-1`);
  for (const [p, id] of [[a, 'app'], [a, 'stage'], [b, 'stage'], [b, 'floatBar']]) assert(await top(p, id), id + ' is below the task');
  await sleep(500); await a.shot('task'); await b.shot('task-code'); assert.equal(await a.js('state.video.playing'), false);
  await a.js(`$('taskDone').click()`); for (const p of [a, b]) await until(() => p.js(`$('task').hidden&&player.getPlayerState()===1`), 'video to go on');
  assert.equal(await b.js(`$('told').textContent`), 'Everyone is done. On with the video'); await synced('going on after a checkpoint'); assert.equal(await b.js('state.task'), null);
  await b.js(`$('floatPoint').click();$('pointText').value='Now this one';$('pointNow').click()`); await until(() => shown(a), 'checkpoint now'); await until(() => a.js('player.getPlayerState()===2'), 'pause now');
  await a.js(`$('taskGo').click()`); await until(() => b.js(`$('task').hidden&&player.getPlayerState()===1`), 'continue without waiting'); await b.js(`document.querySelector('[data-set=split]').click()`);
  await a.js(`document.querySelector('#pointList button').click()`); await until(() => b.js(`$('pointList').children.length===1`), 'removed');
  console.log('ok  a checkpoint pauses both, waits until both are done, and can be started, continued and removed');

  await a.js(`$('seek').value=player.getDuration()-5;$('seek').onchange()`);
  await until(() => a.js(`!state.video.playing`), 'end of the video'); await sleep(3000);
  assert.equal(await a.js('state.video.playing'), false); assert(await a.js('player.getCurrentTime()>player.getDuration()-4'));
  console.log('ok  the end of the lecture stays the end');
  await a.js(`$('float').click()`);
  await until(() => a.js(`!!pipWin&&pipWin.getComputedStyle(pipWin.document.querySelector('.cam')).borderRadius==='10px'`), 'webcam window with its styles'); console.log('ok  webcams stay on top in their own window');
  await a.js('pipWin.close()');

  const wide = `document.documentElement.scrollWidth>innerWidth`;
  await b.call('Emulation.setDeviceMetricsOverride', { width: 390, height: 780, deviceScaleFactor: 2, mobile: true }); await sleep(600);
  assert.equal(await b.js(wide), false); assert(await b.js(`[...document.querySelectorAll('#top button')].every(x=>{const r=x.getBoundingClientRect();return r.width>=30&&r.left>=0&&r.right<=innerWidth&&x.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2))})`), 'top bar fits a phone');
  await b.shot('phone');
  await b.js(`$('pointAdd').click()`); await sleep(300); await b.shot('phone-form'); assert(await b.js(`(r=>r.left>=0&&r.right<=innerWidth)($('pointBox').getBoundingClientRect())`));
  await b.js(`$('pointAt').value='0:30';$('pointAt').oninput();$('pointAt').value=pointFrom='0:30';$('pointAt').oninput();$('pointText').value='Write binary search without looking at the lecture, then try it with an empty list';$('pointNow').click()`); await until(() => shown(b), 'task on a phone'); await sleep(1500); await b.shot('phone-task'); assert.equal(await b.js(wide), false); await b.js(`$('taskGo').click()`); await until(() => b.js(`$('task').hidden`), 'task gone');
  await b.js(`setTimeout(()=>$('leave').click())`); await until(() => a.js('state.members.length===1'), 'friend to leave');
  await until(() => b.js(`document.readyState==='complete'&&!location.hash&&!$('home').hidden&&!$('rejoin').hidden`), 'front page'); await b.shot('left');
  assert.equal(await b.js(`$('rejoin').querySelector('a').href`), link);
  assert.equal(await b.js(`!$('myRooms').hidden&&$('myRooms').querySelector('a').href`), link, 'the room is in Your rooms');
  assert.match(await b.js(`$('myRooms').textContent`), /with Virat/);
  await b.js(`setTimeout(()=>$('rejoin').querySelector('a').click())`); await until(() => b.js(`document.body.classList.contains('invited')`), 'way back');
  console.log('ok  fits a phone, leaving is noticed at once, and the room is kept in Your rooms');
  for (const p of [a, b]) { const own = p.errors.filter((e) => /Content Security|room\.js|Uncaught/.test(e)); assert.deepEqual(own, []); }
  console.log('BROWSER TEST PASSED', base);
} catch (e) {
  console.error('FAILED:', e.message); await a?.shot('fail-a'); await b?.shot('fail-b');
  console.error([...(a?.errors || []), ...(b?.errors || [])].slice(0, 8)); process.exitCode = 1;
} finally { chrome.kill(); if (server) stop(server); await sleep(300); process.exit(); }
