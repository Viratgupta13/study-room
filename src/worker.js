// Each room is one Durable Object. It keeps who is here and where the video is, and passes call setup
// between people. Webcams, voice and screens go directly between them and never come through here.
import { DurableObject } from 'cloudflare:workers';
import { handleAi } from './tutor.js';
export { Tutor } from './tutor.js';

const MAX_PEOPLE = 6; // everyone sends video to everyone, so more than this gets slow
const MAX_MESSAGE = 64 * 1024;
const MODES = ['split', 'code'];
const STATUSES = ['Watching', 'Coding', 'Stuck', 'Done'];
const ICE = [{ urls: 'stun:stun.cloudflare.com:3478' }];
const KEEP_EMPTY_ROOM = 30 * 24 * 3600 * 1000;
const MAX_POINTS = 30, MAX_VIDEOS = 50; // checkpoints per video, and videos with checkpoints per room
const SILENT_TOO_LONG = 150 * 1000; // pages ping every 20s, or once a minute when Chrome slows a hidden tab

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/api/ai') return handleAi(request, env);
    if (url.pathname !== '/ws') return new Response('Not found', { status: 404 });
    if (request.headers.get('upgrade') !== 'websocket') return new Response('WebSocket only', { status: 426 });
    // Other websites must not be able to use rooms through a visitor's browser.
    const origin = request.headers.get('origin');
    if (!origin || !URL.canParse(origin) || new URL(origin).host !== url.host) return new Response('Wrong origin', { status: 403 });
    const room = url.searchParams.get('room') || '';
    // The code is the only key to a room, so short ones that could be guessed are refused.
    if (!/^[\w-]{16,64}$/.test(room)) return new Response('Bad room', { status: 400 });
    const { success } = await env.JOINS.limit({ key: request.headers.get('cf-connecting-ip') || 'local' });
    if (!success) return new Response('Too many tries', { status: 429 });
    return env.ROOMS.get(env.ROOMS.idFromName(room)).fetch(request);
  },
};

const speed = (v) => v.rate || 1; // rooms saved before speeds existed have none
const position = (v) => (v.playing ? v.pos + (Date.now() - v.at) / 1000 * speed(v) : v.pos);
const usual = (mode) => (mode === 'code' ? 'Coding' : 'Watching');
const whatChanged = (a, b) => (a.id !== b.id ? 'changed' : a.playing !== b.playing ? (b.playing ? 'played' : 'paused') : speed(a) !== b.rate ? 'sped' : 'skipped');
const tell = (ws, msg) => { try { ws.send(JSON.stringify(msg)); } catch {} };

export class Room extends DurableObject {
  budgets = new Map();

  constructor(ctx, env) {
    super(ctx, env);
    // Answered without waking the room up.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
    ctx.blockConcurrencyWhile(async () => {
      this.video = (await ctx.storage.get('video')) || { id: null, playing: false, pos: 0, at: Date.now() }; // a new room waits for someone to pick a lecture
      this.task = (await ctx.storage.get('task')) || null; // the checkpoint everyone is working on now
      await this.loadPoints();
    });
  }

  fetch() {
    if (this.ctx.getWebSockets().length >= MAX_PEOPLE * 3) return new Response('Room is busy', { status: 503 });
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server);
    return new Response(null, { status: 101, webSocket: client });
  }

  // Person data lives on the connection itself, which survives the room going to sleep.
  people(except) {
    const list = [];
    for (const ws of this.ctx.getWebSockets()) {
      const me = ws !== except && ws.readyState === WebSocket.OPEN && ws.deserializeAttachment();
      if (!me) continue;
      const seen = Math.max(me.since, this.ctx.getWebSocketAutoResponseTimestamp(ws)?.getTime() || 0);
      if (Date.now() - seen > SILENT_TOO_LONG) ws.close(4000, 'Silent');
      else list.push({ ws, me });
    }
    return list;
  }

  sync(except, did) {
    const people = this.people(except);
    const state = {
      type: 'state', now: Date.now(), video: this.video, points: this.points, task: this.task, did,
      members: people.map(({ me }) => ({ pid: me.pid, name: me.name, status: me.status, mode: me.mode, screen: me.screen, mic: me.mic, cam: me.cam })),
    };
    for (const { ws } of people) tell(ws, state);
  }

  async webSocketMessage(ws, text) {
    if (typeof text !== 'string' || text.length > MAX_MESSAGE) return ws.close(1009, 'Too large');
    if (!this.withinBudget(ws)) return ws.close(1008, 'Too many messages');
    let msg;
    try { msg = JSON.parse(text); } catch { return; }
    if (!msg || typeof msg !== 'object') return;
    const me = ws.deserializeAttachment();
    if (!me) return msg.type === 'join' ? this.join(ws, msg) : undefined;
    if (msg.type === 'time') return tell(ws, { type: 'time', sent: msg.sent, now: Date.now() });
    if (msg.type === 'signal') {
      const to = this.people().find((p) => p.me.pid === msg.to);
      if (to) tell(to.ws, { type: 'signal', from: me.pid, data: msg.data });
      return;
    }
    const what = await this.act(ws, me, msg);
    if (!what) return;
    if (msg.type === 'status' && await this.finishIfAllDone()) return;
    // Who did something is only passed on, never stored.
    this.sync(undefined, typeof what === 'string' ? { pid: me.pid, name: me.name, what } : undefined);
  }

  async join(ws, msg) {
    const { name, key } = msg;
    if (typeof name !== 'string' || !name.trim() || typeof key !== 'string' || !/^[\w-]{16,64}$/.test(key)) return ws.close(1008, 'Bad join');
    // Same person coming back after a dropped connection: the old one gives way.
    for (const p of this.people(ws)) if (p.me.key === key) { p.ws.serializeAttachment(null); p.ws.close(4000, 'Replaced'); }
    if (this.people(ws).length >= MAX_PEOPLE) { tell(ws, { type: 'full' }); return ws.close(4001, 'Full'); }
    const mode = MODES.includes(msg.mode) ? msg.mode : 'split';
    // Done counts only for the checkpoint it was pressed for.
    const known = STATUSES.includes(msg.status) && (msg.status !== 'Done' || (this.task && msg.task === this.task.id));
    const me = {
      pid: crypto.randomUUID(), key, name: name.trim().slice(0, 30), since: Date.now(), mode, screen: msg.screen === true, mic: msg.mic === true, cam: msg.cam === true,
      status: known ? msg.status : usual(mode),
    };
    ws.serializeAttachment(me);
    tell(ws, { type: 'hello', pid: me.pid, ice: ICE, now: Date.now() });
    if (await this.finishIfAllDone()) return;
    await this.plan();
    this.sync();
  }

  // Does what a person asked. Answers false if nothing changed, or what to tell everyone that they did.
  async act(ws, me, msg) {
    switch (msg.type) {
      case 'video': {
        const v = this.video, id = /^[\w-]{11}$/.test(msg.id || '') ? msg.id : v.id;
        if (!id) return false; // nothing to play yet
        const playing = typeof msg.playing === 'boolean' ? msg.playing : v.playing;
        let pos = Number.isFinite(msg.pos) ? Math.max(0, msg.pos) : position(v), passed = v.passed;
        const rate = Number.isFinite(msg.rate) ? Math.min(2, Math.max(0.25, msg.rate)) : speed(v);
        // A player that runs a moment ahead must not carry everyone past a checkpoint by pausing.
        const next = this.next();
        if (id === v.id && v.playing && !playing && next && pos >= next.at && pos < next.at + 3) pos = next.at - 0.1;
        const what = msg.ended ? true : whatChanged(v, { id, playing, rate });
        // Playing, or opening another video, ends the checkpoint for everyone.
        if (this.task && (playing || id !== v.id)) { passed = this.task.id; await this.setTask(null); }
        await this.setVideo({ id, playing, pos, rate, at: Date.now(), passed: id === v.id ? passed : undefined });
        return what;
      }
      case 'point': {
        const text = typeof msg.text === 'string' ? msg.text.replace(/\s+/g, ' ').trim().slice(0, 200) : '';
        if (!text || !this.video.id || !Number.isFinite(msg.at) || msg.at > 360000 || msg.video !== this.video.id) return false;
        const at = Math.max(1, Math.floor(msg.at)), key = 'points:' + this.video.id;
        // Two checkpoints at nearly the same moment would interrupt twice, so the newer one takes the place.
        const others = this.points.filter((p) => Math.abs(p.at - at) >= 5);
        if (others.length >= MAX_POINTS) return false;
        if (!this.points.length && (await this.ctx.storage.list({ prefix: 'points:' })).size >= MAX_VIDEOS) return false;
        const point = { id: crypto.randomUUID(), at, text };
        this.points = [...others, point].sort((a, b) => a.at - b.at);
        await this.ctx.storage.put(key, this.points);
        if (msg.start === true) { await this.startTask(point); return 'started'; }
        await this.plan();
        return 'added';
      }
      case 'unpoint': {
        const left = this.points.filter((p) => p.id !== msg.id), key = 'points:' + this.video.id;
        if (left.length === this.points.length) return false;
        this.points = left;
        await (left.length ? this.ctx.storage.put(key, left) : this.ctx.storage.delete(key));
        await this.plan();
        return 'removed';
      }
      case 'continue':
        if (!this.task || msg.task !== this.task.id) return false;
        await this.endTask();
        return 'continued';
      case 'mode':
        if (!MODES.includes(msg.mode)) return false;
        me.mode = msg.mode;
        if (['Watching', 'Coding'].includes(me.status)) me.status = usual(me.mode);
        ws.serializeAttachment(me);
        return true;
      case 'status':
        if (!STATUSES.includes(msg.status) || (msg.status === 'Done' && (!this.task || msg.task !== this.task.id))) return false;
        me.status = msg.status;
        ws.serializeAttachment(me);
        return true;
      case 'media':
        // Whether this person's mic and camera are on, so the others can show a muted sign or a picture instead.
        me.mic = msg.mic === true; me.cam = msg.cam === true;
        ws.serializeAttachment(me);
        return true;
      case 'screen':
        // Only says that a screen is available. The picture goes directly to the people who ask to watch.
        me.screen = msg.on === true;
        ws.serializeAttachment(me);
        return true;
      default:
        return false;
    }
  }

  async setVideo(video) {
    const other = video.id !== this.video.id;
    this.video = video;
    await this.ctx.storage.put('video', video);
    if (other) await this.loadPoints();
    await this.plan();
  }

  /* Checkpoints: at a chosen moment the video pauses for everyone until all have pressed Done, or someone continues. */
  async loadPoints() { this.points = (await this.ctx.storage.get('points:' + this.video.id)) || []; }
  // The next one ahead. The one just finished does not stop people again, unless they go back to watch the part before it.
  next() {
    const v = this.video;
    return this.points.find((p) => p.at > v.pos && !(p.id === v.passed && v.pos > p.at - 5));
  }
  async setTask(task) {
    this.task = task;
    await (task ? this.ctx.storage.put('task', task) : this.ctx.storage.delete('task'));
    for (const { ws, me } of this.people()) if (me.status === 'Done') { me.status = usual(me.mode); ws.serializeAttachment(me); }
  }
  async startTask(point) {
    await this.setTask({ ...point, began: Date.now() });
    await this.setVideo({ ...this.video, playing: false, pos: point.at, at: Date.now() });
  }
  async endTask() {
    const { id, at } = this.task;
    await this.setTask(null);
    await this.setVideo({ ...this.video, playing: true, pos: at, at: Date.now(), passed: id });
  }
  allDone(people = this.people()) { return !!this.task && people.length > 0 && people.every((p) => p.me.status === 'Done'); }
  async finishIfAllDone() {
    if (!this.allDone()) return false;
    await this.endTask();
    this.sync(undefined, { what: 'finished' });
    return true;
  }

  // The room sleeps between messages, so it sets one alarm for whatever comes next.
  async plan(except) {
    const people = this.people(except), v = this.video, next = v.playing && !this.task && this.next();
    const when = !people.length ? Date.now() + KEEP_EMPTY_ROOM
      : this.allDone(people) ? Date.now() + 10000 // the last one working left; they may only have lost their connection
      : next ? v.at + (next.at - v.pos) / speed(v) * 1000 : 0;
    await (when ? this.ctx.storage.setAlarm(Math.max(Date.now(), when)) : this.ctx.storage.deleteAlarm());
  }

  // Call setup sends bursts, so this allows many at once but not for long.
  withinBudget(ws) {
    const now = Date.now(), b = this.budgets.get(ws) || { left: 400, at: now };
    b.left = Math.min(400, b.left + (now - b.at) / 1000 * 20) - 1;
    b.at = now;
    this.budgets.set(ws, b);
    return b.left >= 0;
  }

  async webSocketClose(ws, code) {
    try { ws.close([1004, 1005, 1006, 1015].includes(code) ? 1000 : code); } catch {}
    await this.left(ws);
  }
  webSocketError(ws) { return this.left(ws); }

  async left(ws) {
    this.budgets.delete(ws);
    if (this.people(ws).length) { await this.plan(ws); return this.sync(ws); }
    // Last one out pauses the video. The spot is kept, so the same link works next time.
    if (this.video.playing) await this.setVideo({ ...this.video, playing: false, pos: position(this.video), at: Date.now() });
    await this.plan(ws);
  }

  async alarm() {
    if (!this.people().length) {
      // The video was last touched before everyone left, so a recent time means this alarm was for something else.
      if (Date.now() - this.video.at < KEEP_EMPTY_ROOM - 60000) return this.plan();
      return this.ctx.storage.deleteAll();
    }
    if (await this.finishIfAllDone()) return;
    const next = this.video.playing && !this.task && this.next();
    if (!next || position(this.video) < next.at - 0.3) return this.plan();
    await this.startTask(next);
    this.sync(undefined, { what: 'reached' });
  }
}
