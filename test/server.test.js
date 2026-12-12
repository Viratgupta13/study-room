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
  assert.equal(a.state().video.playing, true);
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
  for (const m of ['not json', 'null', '5', { type: 'mode', mode: 'talk' }, { type: 'video', id: '<script>', pos: -5 }, { type: 'nope' }]) a.send(m);
  await sleep(300);
  assert.equal(a.state().video.id, 'rfscVS0vtbw');
  assert.equal(a.state().video.pos, 0);
  for (let i = 0; i < 600; i++) a.send({ type: 'nope' });
  assert.equal(await a.closed, 1008);
  const b = await person(room, 'B');
  b.send('x'.repeat(70000));
  assert.equal(await b.closed, 1009);
});
