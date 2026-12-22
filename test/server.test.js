// Runs the real server code in Cloudflare's local runtime and talks to it the way a page does.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';

const PORT = 8791, HOST = `localhost:${PORT}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const code = () => 'test-' + crypto.randomUUID();
let dev;

before(async () => {
  dev = spawn('node_modules/.bin/wrangler', ['dev', '--port', String(PORT), '--inspector-port', '0'], { stdio: 'ignore', detached: true });
  for (let i = 0; i < 120; i++) { if (await fetch('http://' + HOST).then((r) => r.ok, () => false)) return; await sleep(250); }
  throw new Error('wrangler dev did not start');
});
after(() => { try { process.kill(-dev.pid); } catch {} });

function socket(room, origin = 'http://' + HOST) {
  const ws = new WebSocket(`ws://${HOST}/ws?room=${room}`, { headers: { origin } });
  const got = [], p = { ws, got, closed: new Promise((r) => { ws.onclose = (e) => r(e.code); }) };
  ws.onmessage = (e) => got.push(e.data === 'pong' ? { type: 'pong' } : JSON.parse(e.data));
  p.open = new Promise((r) => { ws.onopen = () => r(true); ws.onerror = () => r(false); });
  p.send = (m) => ws.send(typeof m === 'string' ? m : JSON.stringify(m));
  p.state = () => got.findLast((m) => m.type === 'state');
  p.until = async (check, what) => { for (let i = 0; i < 80; i++) { if (check()) return; await sleep(50); } throw new Error('Timed out: ' + what); };
  return p;
}
async function person(room, name, extra = {}) {
  const p = socket(room);
  assert(await p.open);
  p.key = extra.key || crypto.randomUUID();
  p.send({ type: 'join', name, key: p.key, ...extra });
  await p.until(() => p.got.some((m) => m.type === 'hello'), name + ' to join');
  p.pid = p.got.find((m) => m.type === 'hello').pid;
  return p;
}

test('pages and security headers are served', async () => {
  const home = await fetch('http://' + HOST);
  assert.match(await home.text(), /Study room/);
  assert.match(home.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  for (const p of ['/privacy', '/terms', '/room.js', '/style.css', '/icon.svg']) assert.equal((await fetch('http://' + HOST + p)).status, 200, p);
  assert.equal((await fetch('http://' + HOST + '/nope')).status, 404);
});

test('other websites and short room codes are refused', async () => {
  assert.equal(await socket(code(), 'https://evil.example').open, false);
  assert.equal(await socket('python-1').open, false);
});

test('people see each other, the video and only their own room', async () => {
  const room = code(), a = await person(room, 'Virat'), b = await person(room, 'Aman'), c = await person(code(), 'Other');
  await a.until(() => a.state()?.members.length === 2, 'both');
  b.send({ type: 'video', id: 'kqtD5dpn9C8', playing: true, pos: 90 });
  await a.until(() => a.state().video.id === 'kqtD5dpn9C8', 'video');
  assert.equal(a.state().video.playing, true); assert.equal(a.state().did.what, 'changed'); assert.equal(typeof a.state().did.name, 'string');
  b.send({ type: 'video', playing: false }); await a.until(() => a.state().did?.what === 'paused', 'who paused');
  b.send({ type: 'video', playing: true }); await a.until(() => a.state().did?.what === 'played', 'who played');
  assert.equal(c.state().members.length, 1);
  a.send({ type: 'mode', mode: 'code' });
  await b.until(() => b.state().members.find((m) => m.name === 'Virat').status === 'Coding', 'status');
  assert(!JSON.stringify(b.got).includes(a.key), 'keys stay private');
});

test('call setup reaches only the person it is for', async () => {
  const room = code(), [a, b, c] = [await person(room, 'A'), await person(room, 'B'), await person(room, 'C')];
  a.send({ type: 'signal', to: b.pid, data: { hi: 1 } });
  await b.until(() => b.got.some((m) => m.type === 'signal'), 'signal');
  assert.equal(b.got.find((m) => m.type === 'signal').from, a.pid);
  assert(!c.got.some((m) => m.type === 'signal'));
});

test('coming back replaces the old connection', async () => {
  const room = code(), a = await person(room, 'A'), b = await person(room, 'B');
  const again = await person(room, 'A', { key: a.key, mode: 'code' });
  await b.until(() => b.state().members.some((m) => m.pid === again.pid), 'new connection');
  assert.equal(b.state().members.length, 2);
  assert.equal(await a.closed, 4000);
});

test('a seventh person is told the room is full', async () => {
  const room = code();
  for (let i = 0; i < 6; i++) await person(room, 'P' + i);
  const p = socket(room); await p.open;
  p.send({ type: 'join', name: 'Late', key: crypto.randomUUID() });
  assert.equal(await p.closed, 4001);
  assert(p.got.some((m) => m.type === 'full'));
});

test('an empty room is paused and remembers the spot', async () => {
  const room = code(), a = await person(room, 'A');
  a.send({ type: 'video', id: 'kqtD5dpn9C8', playing: true, pos: 300 });
  await a.until(() => a.state().video.playing, 'play');
  a.ws.close(); await a.closed; await sleep(800);
  const b = await person(room, 'B');
  await b.until(() => b.state(), 'state');
  assert.equal(b.state().video.id, 'kqtD5dpn9C8');
  assert.equal(b.state().video.playing, false);
  assert(b.state().video.pos >= 300 && b.state().video.pos < 305);
  assert.equal(b.state().members.length, 1);
});

test('bad input is ignored and floods are cut off', async () => {
  const room = code(), a = await person(room, 'A');
  a.send('ping');
  await a.until(() => a.got.some((m) => m.type === 'pong'), 'pong');
  a.send({ type: 'time', sent: 5 }); await a.until(() => a.got.some((m) => m.type === 'time' && m.sent === 5 && Math.abs(m.now - Date.now()) < 500), 'time');
  for (const m of ['not json', 'null', '5', { type: 'mode', mode: 'talk' }, { type: 'video', id: '<script>', pos: -5 }, { type: 'nope' }]) a.send(m);
  await sleep(300);
  assert.equal(a.state().video.id, null); // a new room has no lecture until someone picks one
  a.send({ type: 'video', playing: true }); await sleep(200);
  assert.equal(a.state().video.playing, false);
  assert.equal(a.state().video.pos, 0);
  for (let i = 0; i < 600; i++) a.send({ type: 'nope' });
  assert.equal(await a.closed, 1008);
  const b = await person(room, 'B');
  b.send('x'.repeat(70000));
  assert.equal(await b.closed, 1009);
});

test('a checkpoint pauses everyone until all are done', async () => {
  const room = code(), a = await person(room, 'A'), b = await person(room, 'B'), id = 'kqtD5dpn9C8';
  a.send({ type: 'video', id, playing: false, pos: 100 });
  await b.until(() => b.state()?.video.id === id, 'video');
  a.send({ type: 'point', video: id, at: 103, text: '  Write\n it  yourself ' });
  a.send({ type: 'point', video: id, at: 500, text: 'Later' });
  await b.until(() => b.state().points.length === 2, 'points');
  assert.equal(b.state().points[0].text, 'Write it yourself'); assert.equal(b.state().did.what, 'added');
  for (const m of [{ at: 5, text: ' ' }, { at: NaN, text: 'x' }, { at: 5, text: 'x', video: 'rfscVS0vtbw' }]) a.send({ type: 'point', video: id, ...m });
  a.send({ type: 'status', status: 'Done' }); await sleep(200);
  assert.equal(b.state().points.length, 2); assert.equal(b.state().members.some((m) => m.status === 'Done'), false);

  const began = Date.now();
  a.send({ type: 'video', playing: true });
  await b.until(() => b.state().task, 'checkpoint');
  assert(Math.abs(Date.now() - began - 3000) < 900, 'on time: ' + (Date.now() - began));
  assert.equal(b.state().video.playing, false); assert.equal(b.state().video.pos, 103); assert.equal(b.state().did.what, 'reached');
  const task = b.state().task.id;
  a.send({ type: 'status', status: 'Done', task });
  await b.until(() => b.state().members.find((m) => m.name === 'A').status === 'Done', 'A done');
  assert(b.state().task, 'waits for B');
  const again = await person(room, 'A', { key: a.key, status: 'Done', task }); // lost the connection for a moment
  assert.equal(b.state().members.find((m) => m.pid === again.pid).status, 'Done');
  b.send({ type: 'status', status: 'Done', task });
  await b.until(() => !b.state().task, 'all done');
  assert.equal(b.state().video.playing, true); assert.equal(b.state().did.what, 'finished'); assert(b.state().members.every((m) => m.status === 'Watching'));

  // Pausing a moment later, a little behind the others, does not bring the same checkpoint back. Going back further does.
  b.send({ type: 'video', playing: false, pos: 102.5 }); b.send({ type: 'video', playing: true, pos: 102.5 }); await sleep(1300);
  assert.equal(b.state().task, null);
  b.send({ type: 'video', playing: true, pos: 97.5 }); await sleep(3000); await b.until(() => b.state().task, 'again');
});

test('a checkpoint can be started now, continued by anyone, removed, and stays with the room', async () => {
  const room = code(), a = await person(room, 'A'), b = await person(room, 'B'), id = 'kqtD5dpn9C8';
  a.send({ type: 'video', id, playing: true, pos: 200 });
  a.send({ type: 'point', video: id, at: 200, text: 'Now', start: true });
  await b.until(() => b.state()?.task, 'start');
  assert.equal(b.state().did.what, 'started'); assert.equal(b.state().video.playing, false);
  b.send({ type: 'continue', task: 'old' }); await sleep(200); assert(b.state().task);
  b.send({ type: 'continue', task: b.state().task.id }); await b.until(() => !b.state().task, 'continue');
  assert.equal(b.state().video.playing, true); assert.equal(b.state().did.name, 'B');
  a.send({ type: 'point', video: id, at: 203, text: 'Instead' });
  await b.until(() => b.state().points[0].text === 'Instead', 'replaced'); assert.equal(b.state().points.length, 1);
  // A player slightly ahead cannot pause everyone past it.
  a.send({ type: 'video', playing: false, pos: 204 }); await b.until(() => !b.state().video.playing, 'pause'); assert(b.state().video.pos < 203);
  b.send({ type: 'video', id: 'rfscVS0vtbw', playing: false, pos: 0 }); await b.until(() => b.state().points.length === 0, 'other video');
  for (const p of [a, b]) { p.ws.close(); await p.closed; } await sleep(500);
  const c = await person(room, 'C'); await c.until(() => c.state(), 'state');
  c.send({ type: 'video', id, playing: false, pos: 0 }); await c.until(() => c.state().points.length === 1, 'kept');
  c.send({ type: 'unpoint', id: c.state().points[0].id }); await c.until(() => c.state().points.length === 0, 'removed');
});

test('the speed is the same for everyone, and the room clock follows it', async () => {
  const room = code(), a = await person(room, 'A'), b = await person(room, 'B');
  a.send({ type: 'video', id: 'rfscVS0vtbw', playing: true, pos: 0 }); await b.until(() => b.state()?.video.playing, 'play');
  a.send({ type: 'video', pos: 10, rate: 2 }); await b.until(() => b.state().video.rate === 2, 'speed');
  assert.equal(b.state().did.what, 'sped');
  const began = Date.now(); b.send({ type: 'point', video: 'rfscVS0vtbw', at: 16, text: 'Now' });
  await b.until(() => b.state().task, 'checkpoint at double speed'); assert(Date.now() - began < 3600, 'after 3 seconds, not 6');
  b.send({ type: 'continue', task: b.state().task.id }); await b.until(() => b.state().video.playing, 'go on'); assert.equal(b.state().video.rate, 2);
  await sleep(1000); b.send({ type: 'video', playing: false }); await b.until(() => !b.state().video.playing, 'pause');
  assert(b.state().video.pos > 17.8 && b.state().video.pos < 19.5, 'two seconds of lecture in one');
  a.send({ type: 'video', rate: 99 }); a.send({ type: 'video', rate: 'x' }); await sleep(200); assert.equal(b.state().video.rate, 2);
});

test('when the only one still working leaves, the video goes on', async () => {
  const room = code(), a = await person(room, 'A'), b = await person(room, 'B');
  a.send({ type: 'video', id: 'rfscVS0vtbw', playing: false, pos: 0 }); await a.until(() => a.state()?.video.id === 'rfscVS0vtbw', 'lecture');
  a.send({ type: 'point', video: 'rfscVS0vtbw', at: 50, text: 'Now', start: true });
  await a.until(() => a.state()?.task, 'start');
  a.send({ type: 'status', status: 'Done', task: a.state().task.id }); await a.until(() => a.state().members.some((m) => m.status === 'Done'), 'done');
  b.ws.close(); await b.closed; await sleep(1500); assert(a.state().task, 'waits in case B only lost the connection');
  for (let i = 0; i < 4 && a.state().task; i++) await sleep(3000);
  assert.equal(a.state().task, null); assert.equal(a.state().video.playing, true);
});
