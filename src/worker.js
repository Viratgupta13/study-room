// Each room is one Durable Object. It keeps who is here and where the video is, and passes call setup
// between people. Webcams, voice and screens go directly between them and never come through here.
import { DurableObject } from 'cloudflare:workers';

const MAX_PEOPLE = 6; // everyone sends video to everyone, so more than this gets slow
const MAX_MESSAGE = 64 * 1024;
const MODES = ['split', 'code'];
const STATUSES = ['Watching', 'Coding', 'Stuck', 'Done'];
const ICE = [{ urls: 'stun:stun.cloudflare.com:3478' }];
const FIRST_VIDEO = 'rfscVS0vtbw';
const KEEP_EMPTY_ROOM = 30 * 24 * 3600 * 1000;
const SILENT_TOO_LONG = 150 * 1000; // pages ping every 20s, or once a minute when Chrome slows a hidden tab

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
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

const position = (v) => (v.playing ? v.pos + (Date.now() - v.at) / 1000 : v.pos);
const tell = (ws, msg) => { try { ws.send(JSON.stringify(msg)); } catch {} };

export class Room extends DurableObject {
  budgets = new Map();

  constructor(ctx, env) {
    super(ctx, env);
    // Answered without waking the room up.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
    ctx.blockConcurrencyWhile(async () => {
      this.video = (await ctx.storage.get('video')) || { id: FIRST_VIDEO, playing: false, pos: 0, at: Date.now() };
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

  sync(except) {
    const people = this.people(except);
    const state = {
      type: 'state', now: Date.now(), video: this.video,
      members: people.map(({ me }) => ({ pid: me.pid, name: me.name, status: me.status, mode: me.mode, screen: me.screen })),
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
    if (msg.type === 'signal') {
      const to = this.people().find((p) => p.me.pid === msg.to);
      if (to) tell(to.ws, { type: 'signal', from: me.pid, data: msg.data });
      return;
    }
    if (!await this.act(me, msg)) return;
    ws.serializeAttachment(me);
    this.sync();
  }

  async join(ws, msg) {
    const { name, key } = msg;
    if (typeof name !== 'string' || !name.trim() || typeof key !== 'string' || !/^[\w-]{16,64}$/.test(key)) return ws.close(1008, 'Bad join');
    // Same person coming back after a dropped connection: the old one gives way.
    for (const p of this.people(ws)) if (p.me.key === key) { p.ws.serializeAttachment(null); p.ws.close(4000, 'Replaced'); }
    if (this.people(ws).length >= MAX_PEOPLE) { tell(ws, { type: 'full' }); return ws.close(4001, 'Full'); }
    const mode = MODES.includes(msg.mode) ? msg.mode : 'split';
    const me = {
      pid: crypto.randomUUID(), key, name: name.trim().slice(0, 30), since: Date.now(), mode, screen: msg.screen === true,
      status: STATUSES.includes(msg.status) ? msg.status : mode === 'code' ? 'Coding' : 'Watching',
    };
    ws.serializeAttachment(me);
    await this.ctx.storage.deleteAlarm();
    tell(ws, { type: 'hello', pid: me.pid, ice: ICE, now: Date.now() });
    this.sync();
  }

  async act(me, msg) {
    switch (msg.type) {
      case 'video': {
        const v = this.video;
        await this.setVideo({
          id: /^[\w-]{11}$/.test(msg.id || '') ? msg.id : v.id,
          playing: typeof msg.playing === 'boolean' ? msg.playing : v.playing,
          pos: Number.isFinite(msg.pos) ? Math.max(0, msg.pos) : position(v),
          at: Date.now(),
        });
        return true;
      }
      case 'mode':
        if (!MODES.includes(msg.mode)) return false;
        me.mode = msg.mode;
        if (msg.mode === 'code' && me.status === 'Watching') me.status = 'Coding';
        if (msg.mode === 'split' && me.status === 'Coding') me.status = 'Watching';
        return true;
      case 'status':
        if (!STATUSES.includes(msg.status)) return false;
        me.status = msg.status;
        return true;
      case 'screen':
        // Only says that a screen is available. The picture goes directly to the people who ask to watch.
        me.screen = msg.on === true;
        return true;
      default:
        return false;
    }
  }

  async setVideo(video) {
    this.video = video;
    await this.ctx.storage.put('video', video);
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
    if (this.people(ws).length) return this.sync(ws);
    // Last one out pauses the video. The spot is kept, so the same link works next time.
    if (this.video.playing) await this.setVideo({ ...this.video, playing: false, pos: position(this.video), at: Date.now() });
    await this.ctx.storage.setAlarm(Date.now() + KEEP_EMPTY_ROOM);
  }

  async alarm() {
    if (!this.people().length) await this.ctx.storage.deleteAll();
  }
}
