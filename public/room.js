const $ = (id) => document.getElementById(id);
const fmt = (s) => { s = Math.max(0, Math.floor(s)); const h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60; return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(s % 60).padStart(2, '0'); };
const newCode = () => [...crypto.getRandomValues(new Uint8Array(20))].map((n) => 'abcdefghjkmnpqrstuvwxyz23456789'[n % 31]).join('');
const me = { pid: '', key: crypto.randomUUID(), name: '', room: '' };
const linkRoom = () => { const r = new URLSearchParams(location.hash.slice(1)).get('room') || ''; return /^[\w-]{16,64}$/.test(r) ? r : ''; };
function showJoin() {
  const invited = !!linkRoom();
  document.body.className = invited ? 'home invited' : 'home';
  if (invited) $('joinInfo').textContent = 'A friend invited you to their study room. Enter your name to join.';
  $('go').textContent = invited ? 'Join with camera' : 'Create a room';
  $('nocam').textContent = invited ? 'Join without camera' : 'Create without camera';
  if (!invited && location.hash.length > 1) $('joinNote').textContent = 'That invite link is not complete. Ask your friend to copy it again, or create a new room.';
  const mine = savedRooms().find((r) => r.room === linkRoom());
  if (mine) $('joinInfo').textContent = 'Welcome back' + (mine.title ? ' to "' + mine.title + '"' : '') + '. Enter your name to join.';
  showRooms(invited);
}
/* Rooms you have been in are remembered in this browser, so a study group can go back to the same room every day. */
const savedRooms = () => { try { return JSON.parse(localStorage.getItem('rooms')) || []; } catch { return []; } };
const saveRooms = (list) => { try { localStorage.setItem('rooms', JSON.stringify(list.slice(0, 8))); } catch {} };
function rememberRoom() {
  if (!me.room || !state) return;
  const old = savedRooms().find((r) => r.room === me.room) || {};
  const title = (ready && player.getVideoData?.()?.title) || old.title || '';
  const pos = state.video.id ? Math.floor(target()) : 0;
  saveRooms([{ room: me.room, title, pos, at: Date.now(), with: state.members.filter((m) => m.pid !== me.pid).map((m) => m.name).slice(0, 4).join(', ') || old.with || '' }, ...savedRooms().filter((r) => r.room !== me.room)]);
}
function ago(t) {
  const d = Math.floor((Date.now() - t) / 86400000);
  return d < 1 ? 'today' : d === 1 ? 'yesterday' : d + ' days ago';
}
function showRooms(invited) {
  const list = savedRooms().filter((r) => Date.now() - r.at < 30 * 86400000);
  $('myRooms').hidden = invited || !list.length;
  $('myRooms').querySelector('ul').replaceChildren(...list.map((r) => {
    const li = document.createElement('li'), a = document.createElement('a'), b = document.createElement('b'), small = document.createElement('span'), x = document.createElement('button');
    a.href = '#room=' + r.room;
    b.textContent = r.title || 'Room with no lecture yet';
    small.textContent = [r.pos ? 'at ' + fmt(r.pos) : '', r.with ? 'with ' + r.with : '', ago(r.at)].filter(Boolean).join(' · ');
    a.append(b, small);
    x.type = 'button'; x.textContent = '×'; x.title = 'Forget this room'; x.setAttribute('aria-label', 'Forget ' + b.textContent);
    x.onclick = () => { saveRooms(savedRooms().filter((o) => o.room !== r.room)); showRooms(invited); };
    li.append(a, x);
    return li;
  }));
}
showJoin();
try { $('name').value = localStorage.getItem('name') || ''; } catch {}
addEventListener('hashchange', () => { if ((linkRoom() || me.room) && linkRoom() !== me.room) location.reload(); }); // another invite opened in this tab

let state = null, offset = 0, ice = [], local = null, player = null, ready = false;
let myMode = 'split', loadedId = null, selfActionAt = 0, lastT = 0, lastSeen = 0, lastTick = 0, dragging = false;
let screen = null, watching = null; // my shared screen, and whose screen I am watching
const peers = new Map();
const report = { youtube: 'loading', camera: 'not asked', biggestGapMs: 0, hiddenFor: 0 };
const note = (t) => { $('note').textContent = t; };
const member = (pid) => state?.members.find((m) => m.pid === pid);
const label = (id, icon, text, cls = '') => { const b = $(id); b.className = cls; b.querySelector('use').setAttribute('href', '#i-' + icon); b.querySelector('span').textContent = text; b.setAttribute('aria-label', text); b.title = text; };

const send = (msg) => { if (socket?.readyState === 1) socket.send(JSON.stringify(msg)); };

/* Join */
$('join').onsubmit = (e) => { e.preventDefault(); join(true); };
$('nocam').onclick = () => { if ($('join').reportValidity()) join(false); };
async function join(withCam) {
  me.name = $('name').value.trim();
  if (!me.name || me.room) return;
  me.room = linkRoom() || newCode();
  history.replaceState(null, '', '#room=' + me.room);
  try { localStorage.setItem('name', me.name); } catch {}
  $('home').hidden = true; document.body.className = ''; scrollTo(0, 0);
  for (const id of ['top', 'app', 'grip', 'stage']) $(id).hidden = false;
  startLayout();
  if (withCam) {
    try {
      if (!navigator.mediaDevices) throw new DOMException('', 'NotSupportedError');
      local = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true }, video: { width: 320, height: 240, frameRate: 15 } });
      report.camera = 'working';
    } catch (e) { report.camera = e.name; lasting = e.name === 'NotAllowedError' ? 'Camera and mic are blocked. Allow them from the icon beside the address, then reload.' : 'Camera or mic did not start (' + e.name + '). You can still watch and share your screen.'; note(lasting); }
  }
  if (!navigator.mediaDevices?.getDisplayMedia) $('share').hidden = true;
  tile('me', me.name, local); showMine();
  connect();
  loadYouTube();
}

/* Connection to the room. Comes back by itself after a lost network, a sleeping laptop or an update of the site. */
// A slow answer gives a wrong idea of the server's time, so it is asked several times and the quickest answer counts.
let quickest = Infinity, joined = null;
function readClock(sent, now) {
  const took = Date.now() - sent;
  if (took >= 0 && took < quickest) { quickest = took; offset = now - (sent + Date.now()) / 2; }
}
async function askTime(ws) {
  for (let i = 0; i < 8 && ws === socket; i++) { send({ type: 'time', sent: Date.now() }); await new Promise((r) => setTimeout(r, 700)); }
}
let socket = null, tries = 0, lasting = '', joinSentAt = 0, pingAt = 0, heardAt = 0;
function connect() {
  const ws = new WebSocket(location.origin.replace(/^http/, 'ws') + '/ws?room=' + me.room);
  socket = ws;
  // On a bad network an attempt can hang without ever failing.
  setTimeout(() => { if (ws === socket && ws !== joined) lost(); }, 15000);
  ws.onopen = () => {
    joinSentAt = heardAt = Date.now(); pingAt = 0;
    send({ type: 'join', name: me.name, key: me.key, mode: myMode, status: member(me.pid)?.status, task: state?.task?.id, screen: !!screen, mic: micOn(), cam: camOn() });
  };
  ws.onmessage = (e) => {
    if (ws !== socket) return;
    heardAt = Date.now();
    if (e.data === 'pong') return;
    const msg = JSON.parse(e.data);
    if (msg.type === 'hello') {
      // The room sees this as a new person, so calls are set up again from scratch.
      for (const pid of [...peers.keys()]) dropPeer(pid);
      me.pid = msg.pid; ice = msg.ice; tries = 0; joined = ws;
      quickest = Infinity; readClock(joinSentAt, msg.now); askTime(ws);
      note(canPlay ? lasting : NO_PLAY);
    } else if (msg.type === 'time') readClock(msg.sent, msg.now);
    else if (msg.type === 'state') onState(msg);
    else if (msg.type === 'signal') signals = signals.then(() => onSignal(msg));
    else if (msg.type === 'full') { ws.onclose = null; socket = null; tries = -1; showFull(); }
  };
  ws.onclose = () => { if (ws === socket) lost(); };
}
function lost() {
  const old = socket; socket = null; old?.close();
  note('Connection lost. Trying again…');
  setTimeout(() => { if (!socket && tries >= 0) connect(); }, Math.min(15000, 1000 * 2 ** tries++) * (0.7 + Math.random() * 0.6));
}
setInterval(() => {
  if (socket?.readyState !== 1) return;
  if (pingAt && heardAt < pingAt) return lost(); // no answer since the last ping
  pingAt = Date.now(); socket.send('ping');
}, 20000);
function showFull() {
  for (const t of local?.getTracks() || []) t.stop();
  player?.destroy?.(); player = null; ready = false;
  for (const id of ['top', 'app', 'grip', 'stage', 'task', 'ai']) $(id).hidden = true;
  $('pointBox').close();
  $('home').hidden = false; document.body.className = 'home invited'; $('go').hidden = true; $('nocam').hidden = true;
  $('joinNote').textContent = 'This room is full. Six people can be in a room at once. Reload the page to try again.';
}
$('invite').onclick = async () => {
  const url = location.origin + '/#room=' + me.room;
  if (matchMedia('(pointer: coarse)').matches && navigator.share) return navigator.share({ title: 'Study room', text: me.name + ' invited you to a study room', url }).catch(() => {});
  try { await navigator.clipboard.writeText(url); } catch { prompt('Copy this link', url); return; }
  label('invite', 'link', 'Link copied', inviteClass());
  setTimeout(() => label('invite', 'link', 'Copy invite link', inviteClass()), 2000);
};
const inviteClass = () => (state && state.members.length > 1 ? '' : 'main'); // stands out while you are alone

// Loading the front page ends the camera, the calls and the connection. If VS Code has something unsaved, the browser asks first.
$('leave').onclick = () => { rememberRoom(); try { sessionStorage.setItem('left', me.room); } catch {} location.assign('/'); };
addEventListener('pagehide', () => rememberRoom());
try {
  const left = sessionStorage.getItem('left');
  if (left && !location.hash) { $('rejoin').hidden = false; $('rejoin').querySelector('a').href = '/#room=' + left; }
  sessionStorage.removeItem('left');
} catch {}

/* Layout */
let split = 56, spot = null;
function startLayout() {
  for (const b of $('modes').children) b.onclick = () => send({ type: 'mode', mode: b.dataset.set });
  $('grip').onpointerdown = (e) => $('grip').setPointerCapture(e.pointerId);
  $('grip').onpointermove = (e) => {
    if (!$('grip').hasPointerCapture(e.pointerId)) return;
    split = Math.min(75, Math.max(22, e.clientX / innerWidth * 100));
    showMode();
  };
  let grab = null;
  for (const el of [$('floatBar'), $cams]) {
    el.onpointerdown = (e) => { if (myMode !== 'code' || e.target.closest('button') || (el === $cams && pipWin)) return; const r = $('floatBar').getBoundingClientRect(); grab = [e.clientX - r.left, e.clientY - r.top]; el.setPointerCapture(e.pointerId); };
    el.onpointermove = (e) => { if (grab) { spot = [e.clientX - grab[0], e.clientY - grab[1]]; placeFloat(); } };
    el.onpointerup = el.onpointercancel = () => { grab = null; };
  }
  addEventListener('resize', placeFloat);
  showMode();
}
// VS Code is a big download, so it waits until its side of the screen is in view.
let codeFrom = ''; // '' until it opens, then 'browser' or 'laptop'
const usesLaptop = () => { try { return localStorage.getItem('laptop') === 'yes'; } catch { return false; } };
const setUsesLaptop = (on) => { try { localStorage.setItem('laptop', on ? 'yes' : 'no'); } catch {} };
const canUseLaptop = !matchMedia('(pointer: coarse)').matches;
async function openCode() {
  if (codeFrom || $('code').offsetParent === null) return;
  codeFrom = 'opening';
  const found = canUseLaptop && usesLaptop() && await findLaptop();
  if (codeFrom !== 'opening') return;
  if (found?.ready) showLaptop(found); else showBrowserCode();
}
function showBrowserCode() { codeFrom = 'browser'; $('code').src = '/code/'; $('laptop').hidden = !canUseLaptop; $('laptop').textContent = "Use my laptop's VS Code"; $('laptop').className = 'main'; }

/* The VS Code on this person's laptop. Our extension in it answers on one of these addresses, and only to this site. */
const LAPTOP_PORTS = [43110, 43111, 43112];
async function findLaptop() {
  const ask = async (port) => (await fetch(`http://127.0.0.1:${port}/hello`, { cache: 'no-store', targetAddressSpace: 'loopback' })).json().then((r) => ({ ...r, port }));
  const answers = (await Promise.allSettled(LAPTOP_PORTS.map(ask))).filter((a) => a.status === 'fulfilled').map((a) => a.value);
  const found = answers.find((a) => a.ready) || answers[0];
  // It may only point back to itself.
  return found?.ready && !found.url.startsWith(`http://127.0.0.1:${found.port}/`) ? null : found;
}
let looking = 0, laptopUrl = '';
function showLaptop(found) {
  clearInterval(looking); looking = 0; codeFrom = 'laptop'; laptopUrl = found.url; setUsesLaptop(true);
  $('setup').hidden = true; $('folder').hidden = true; $('laptop').hidden = false; $('laptop').className = '';
  $('laptop').textContent = 'Use the browser instead';
  $('code').src = found.url;
}
$('laptop').onclick = () => {
  if (codeFrom === 'laptop') { setUsesLaptop(false); return showBrowserCode(); }
  connectLaptop();
};
async function connectLaptop() {
  $('setup').hidden = false; $('setupText').textContent = 'If your browser asks to connect to apps on this device, allow it.';
  clearInterval(looking);
  let busy = false;
  const look = async () => {
    if (busy) return; busy = true;
    const found = await findLaptop(); busy = false;
    if (!looking) return;
    if (found?.ready) showLaptop(found);
    else $('setupText').textContent = found ? 'Found it. VS Code is getting ready, which can take a few minutes the first time.' : 'Waiting for your VS Code…';
  };
  looking = setInterval(look, 1500); look();
}
$('setupClose').onclick = () => { clearInterval(looking); looking = 0; $('setup').hidden = true; };
// VS Code was closed or restarted on the laptop: its address is then gone or different.
setInterval(async () => {
  if (codeFrom !== 'laptop' || document.hidden) return;
  const found = await findLaptop();
  if (codeFrom !== 'laptop' || (found?.ready && found.url === laptopUrl)) return;
  if (found?.ready) return showLaptop(found);
  if ($('setup').hidden) { connectLaptop(); $('setupText').textContent = 'VS Code on your laptop was closed. Your files are safe there. Connect it again to go on.'; }
}, 10000);
const codeWin = () => $('code').contentWindow;
addEventListener('message', (e) => {
  if (codeFrom !== 'browser' || e.origin !== location.origin || e.source !== codeWin() || e.data !== 'code-ready') return;
  const name = codeWin().laptopFolder();
  $('folder').hidden = !name && !codeWin().canOpenFolder();
  $('folder').firstElementChild.textContent = name ? 'Close laptop folder' : 'Open a folder from my laptop';
});
addEventListener('resize', () => openCode());
$('folder').onclick = async () => {
  if (codeFrom !== 'browser' || !codeWin()?.openFolder) return;
  if (codeWin().laptopFolder()) return codeWin().closeFolder();
  try { await codeWin().openFolder(); } catch (e) { note('That folder did not open: ' + e.message); }
};
function showMode() {
  // With the AI tutor open, the lecture gives up some width so the code keeps room.
  const left = myMode === 'split' ? Math.min(split, Math.max(30, (innerWidth - aiSide() - 560) / innerWidth * 100)) : 0;
  document.body.style.setProperty('--split', left + '%');
  document.body.classList.toggle('alone', !left);
  sizeCams();
  placeFloat();
  for (const b of $('modes').children) b.setAttribute('aria-pressed', b.dataset.set === myMode);
  openCode();
}
// In Code the lecture and the webcams float together over the editor. They are placed, not moved in the page, because moving the player would restart it.
let big = false;
const aiSide = () => (document.body.classList.contains('ai-open') && innerWidth > 820 ? $('ai').offsetWidth : 0);
function placeFloat() {
  if (myMode !== 'code') return;
  const bar = 40, cams = pipWin ? 0 : 108, top = 52 + $('task').offsetHeight, room = innerHeight - top - 16 - bar - cams;
  const wide = innerWidth - aiSide(); // the AI tutor panel takes the right side
  const w = Math.max(200, Math.min(big ? 640 : 360, wide - 16, room * 16 / 9)), h = Math.max(200, Math.round(w * 9 / 16)), all = bar + h + cams;
  const [x, y] = spot || [wide - w - 24, innerHeight - all - 36];
  const set = (k, v) => document.body.style.setProperty(k, Math.round(v) + 'px');
  set('--fx', Math.max(8, Math.min(wide - w - 8, x))); set('--fy', Math.max(top + 8, Math.min(innerHeight - all - 8, y)));
  set('--fw', w); set('--fh', h);
}
$('floatSize').onclick = () => { big = !big; $('floatSize').textContent = big ? 'Smaller' : 'Bigger'; placeFloat(); };
function setMode(mode) { myMode = mode; document.body.dataset.mode = mode; showMode(); }

/* Shared state */
function onState(s) {
  if (s.did) holdUntil = 0;
  // News sent before the room heard about my own skip must not pull the video back.
  if (pending) {
    // Each of my skips comes back once, marked as mine. Until the last one is back, older news would undo the newer skips.
    const mine = s.did?.pid === me.pid && VIDEO_NEWS.includes(s.did.what);
    const theirs = s.did && s.did.pid !== me.pid && VIDEO_NEWS.includes(s.did.what);
    if (mine) pending.left--;
    if (theirs || pending.left <= 0 || s.video.id !== pending.id || Date.now() + offset - pending.at > 5000) pending = null;
    else s.video = state.video;
  }
  state = s;
  const mine = member(me.pid);
  if (mine && mine.mode !== myMode) setMode(mine.mode);
  for (const m of s.members) if (m.pid !== me.pid) { tile(m.pid, m.name); peer(m.pid); }
  for (const pid of [...peers.keys()]) if (!member(pid)) dropPeer(pid);
  if (watching && !member(watching)?.screen) { const n = peers.get(watching)?.name || 'Your friend'; watch(null); note(n + ' stopped sharing.'); }
  $('names').textContent = s.members.length > 1 ? s.members.map((m) => (m.pid === me.pid ? 'You' : m.name)).join(', ') : 'Only you are here so far';
  if ($('invite').className !== inviteClass()) $('invite').className = inviteClass();
  for (const id of ['play', 'floatPlay']) label(id, s.video.playing ? 'pause' : 'play', s.video.playing ? 'Pause for everyone' : 'Play for everyone');
  if (s.did) tellWhat(s.did);
  showPoints(); showTask(mine); showMedia();
  document.body.classList.toggle('novideo', !s.video.id); $('empty').hidden = !!s.video.id;
  label('stuck', 'hand', mine?.status === 'Stuck' ? 'Not stuck any more' : "I'm stuck", mine?.status === 'Stuck' ? 'on' : '');
  for (const m of s.members) {
    const badge = tileOf(m.pid === me.pid ? 'me' : m.pid)?.querySelector('i');
    if (badge) { badge.textContent = ['Stuck', 'Done'].includes(m.status) ? m.status : ''; badge.className = m.status; }
  }
  showScreens();
  applyVideo();
}
// Everyone shares one video, so everyone is told who changed it.
let tellTimer = 0;
function tellWhat({ pid, name, what }) {
  const who = pid === me.pid ? 'You' : name;
  $('told').textContent = {
    paused: who + ' paused the video for everyone', played: who + ' started the video for everyone',
    skipped: who + ' moved the video for everyone to ' + fmt(state.video.pos), changed: who + ' opened a new video for everyone',
    sped: who + ' set the speed to ' + speed() + 'x for everyone',
    added: who + ' saved a checkpoint', removed: who + ' removed a checkpoint', started: who + ' started a checkpoint for everyone',
    continued: who + ' continued the video for everyone', reached: 'Checkpoint! Time to code', finished: 'Everyone is done. On with the video',
  }[what] || '';
  clearTimeout(tellTimer); tellTimer = setTimeout(() => { $('told').textContent = ''; }, 5000);
}

/* Checkpoints: a task at one moment of the video. The room pauses there and waits until everyone is done. */
const make = (tag, text, cls = '') => { const el = document.createElement(tag); el.textContent = text; el.className = cls; return el; };
let shownPoints = '', shownMarks = '';
function showPoints() {
  const key = JSON.stringify(state.points); // unchanged on most updates, and rebuilding would take the focus away
  if (key === shownPoints) return;
  shownPoints = key;
  $('pointList').replaceChildren(...state.points.map((p) => {
    const li = make('li', ''), x = make('button', 'Remove');
    x.setAttribute('aria-label', 'Remove the checkpoint at ' + fmt(p.at)); x.onclick = () => send({ type: 'unpoint', id: p.id });
    const text = make('span', p.text); text.title = p.text;
    li.append(make('b', fmt(p.at)), text, x); return li;
  }));
}
function showMarks(length) {
  const key = shownPoints + length;
  if (key === shownMarks || !length) return;
  shownMarks = key;
  $('marks').replaceChildren(...state.points.filter((p) => p.at <= length).map((p) => { const i = make('i', ''); i.style.left = p.at / length * 100 + '%'; return i; }));
}
function showTask(mine) {
  const t = state.task, done = mine?.status === 'Done';
  $('task').hidden = !t;
  if (!t) return;
  $('taskText').textContent = t.text; $('taskText').title = t.text;
  $('taskWho').replaceChildren(...state.members.map((m) => make('span', (m.pid === me.pid ? 'You' : m.name) + ({ Done: ' ✓ done', Stuck: ' stuck' }[m.status] || ' coding'), m.status)));
  $('taskDone').textContent = done ? 'Not done yet' : "I'm done"; $('taskDone').className = done ? '' : 'main';
  $('taskGo').hidden = state.members.length < 2;
  showTaskTime();
}
function showTaskTime() { if (state?.task) $('taskTime').textContent = fmt((Date.now() + offset - state.task.began) / 1000); }
$('taskDone').onclick = () => send({ type: 'status', status: member(me.pid)?.status === 'Done' ? (myMode === 'code' ? 'Coding' : 'Watching') : 'Done', task: state.task?.id });
$('taskGo').onclick = () => send({ type: 'continue', task: state.task?.id });
// The bar takes its own space, so it never lies over the lecture or the code.
new ResizeObserver(() => { document.body.style.setProperty('--task', $('task').offsetHeight + 'px'); placeFloat(); }).observe($('task'));

// "12:40", "1:02:03" or plain seconds
function readTime(text) {
  const parts = text.trim().split(':');
  if (parts.length > 3 || !parts.every((x) => /^\d{1,5}$/.test(x)) || parts.slice(1).some((x) => +x > 59)) return NaN;
  return parts.reduce((all, x) => all * 60 + +x, 0);
}
let pointVideo = '', pointFrom = '';
$('pointAdd').onclick = $('floatPoint').onclick = () => {
  if (!state) return;
  pointVideo = state.video.id;
  $('pointText').value = ''; $('pointNote').textContent = '';
  $('pointAt').value = pointFrom = fmt(Math.max(1, ready ? player.getCurrentTime() : target())); $('pointAt').oninput();
  $('pointBox').showModal(); $('pointText').focus();
};
// Starting at once belongs to the moment being watched. For another time it would make everyone jump, so it can only be saved.
$('pointAt').oninput = () => { const other = $('pointAt').value.trim() !== pointFrom; $('pointNow').hidden = other; $('pointSave').className = other ? 'main' : ''; };
$('pointClose').onclick = () => $('pointBox').close();
$('pointForm').onsubmit = (e) => {
  e.preventDefault();
  const text = $('pointText').value.trim(), at = readTime($('pointAt').value), length = (ready && player.getDuration()) || Infinity;
  const near = state.points.find((p) => Math.abs(p.at - at) < 5);
  const fail = (message, id) => { $('pointNote').textContent = message; $(id).focus(); };
  if (!text) return fail('Write what everyone should do.', 'pointText');
  if (!Number.isFinite(at) || at < 1) return fail('Write the time like 12:40.', 'pointAt');
  if (at >= length - 1) return fail('The video ends at ' + fmt(length) + '. Choose an earlier time.', 'pointAt');
  if (near) return fail('There is already a checkpoint at ' + fmt(near.at) + '. Remove it first, or choose another time.', 'pointAt');
  if (state.points.length >= 30) return fail('A video can have 30 checkpoints. Remove one first.', 'pointText');
  if (pointVideo !== state.video.id) return fail('A friend opened another video. Close this and try again.', 'pointText');
  if (socket?.readyState !== 1) return fail('The connection is lost. Try again in a moment.', 'pointText');
  send({ type: 'point', video: pointVideo, at, text, start: e.submitter?.value !== 'save' && !$('pointNow').hidden });
  $('pointBox').close();
};
$('stuck').onclick = () => send({ type: 'status', status: member(me.pid)?.status === 'Stuck' ? (myMode === 'code' ? 'Coding' : 'Watching') : 'Stuck' });

/* Screens: nothing is sent until someone asks to watch, and nobody's screen opens by itself. */
function showScreens() {
  const sharing = state.members.filter((m) => m.screen && m.pid !== me.pid);
  $('people').replaceChildren(...sharing.map((m) => watchButton(m, 'main watch')));
}
function watchButton(m, cls) {
  const b = document.createElement('button'); b.className = cls; b.textContent = 'Watch ' + m.name + "'s screen"; b.onclick = () => watch(m.pid);
  return b;
}
function watch(pid) {
  if (watching && peers.has(watching)) send({ type: 'signal', to: watching, data: { watch: false } });
  watching = pid;
  $('screen').srcObject = null;
  $('viewer').hidden = !pid;
  if (pid) {
    $('viewerName').textContent = member(pid).name + "'s screen";
    send({ type: 'signal', to: pid, data: { watch: true } });
    if (innerWidth <= 820 && myMode !== 'code') send({ type: 'mode', mode: 'code' }); // no room for both on a phone
  } else if (document.fullscreenElement) document.exitFullscreen();
  if (state) showScreens();
  showMode();
}
$('viewerStop').onclick = () => watch(null);
$('viewerFull').onclick = () => (document.fullscreenElement ? document.exitFullscreen() : $('viewer').requestFullscreen());
$('viewer').onfullscreenchange = () => { $('viewerFull').textContent = document.fullscreenElement ? 'Leave full screen' : 'Full screen'; };

navigator.mediaDevices?.setCaptureHandleConfig?.({ handle: me.key, permittedOrigins: [location.origin] }); // lets this tab recognise itself when it is shared
$('share').onclick = () => (screen ? stopShare() : startShare());
async function startShare() {
  let s;
  try {
    s = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: 12 }, audio: false, selfBrowserSurface: 'include' });
  } catch (e) { if (e.name !== 'NotAllowedError') note('Screen sharing did not start (' + e.name + ').'); else note('Nothing is being shared. If you did not cancel it, allow your browser to record the screen in the privacy settings of your computer.'); return; }
  const track = s.getVideoTracks()[0];
  // When this tab itself is shared, friends get only VS Code, without the lecture, the webcams or anything else lying over it.
  if (track.getCaptureHandle?.()?.handle === me.key) {
    try {
      if (window.RestrictionTarget && track.restrictTo) await track.restrictTo(await RestrictionTarget.fromElement($('code')));
      else if (window.CropTarget && track.cropTo) await track.cropTo(await CropTarget.fromElement($('code')));
    } catch {}
  }
  track.contentHint = 'detail'; // sharp text matters more than smooth movement
  track.onended = stopShare;
  screen = s;
  note('');
  label('share', 'screen', 'Stop sharing', 'on');
  send({ type: 'screen', on: true });
}
function stopShare() {
  if (!screen) return;
  for (const p of peers.values()) unsendScreen(p);
  for (const t of screen.getTracks()) t.stop();
  screen = null;
  label('share', 'screen', 'Share screen');
  send({ type: 'screen', on: false });
}
function sendScreen(pid, p) {
  if (!screen || p.screenSender) return;
  send({ type: 'signal', to: pid, data: { screenId: screen.id } }); // arrives before the picture does
  p.screenSender = p.pc.addTrack(screen.getVideoTracks()[0], screen);
}
function unsendScreen(p) { if (p.screenSender) { p.pc.removeTrack(p.screenSender); p.screenSender = null; } }

/* Video */
const NO_PLAY = 'YouTube cannot play in this browser. Open the room in Chrome or Edge.';
const target = () => { const v = state.video; return v.playing ? v.pos + (Date.now() + offset - v.at) / 1000 * speed() : v.pos; };
const speed = () => state?.video.rate || 1; // the room's speed, the same for everyone
const canPlay = !!window.MediaSource && ['audio/mp4; codecs="mp4a.40.2"', 'audio/webm; codecs="opus"'].some((t) => MediaSource.isTypeSupported(t));
function loadYouTube() {
  if (!canPlay) note(NO_PLAY);
  window.onYouTubeIframeAPIReady = () => {
    loadedId = state?.video.id || null; // a new room has no lecture yet
    player = new YT.Player('yt', { ...(loadedId ? { videoId: loadedId } : {}), playerVars: { playsinline: 1, rel: 0 }, events: {
      onReady: () => { ready = true; report.youtube = 'loaded'; applyVideo(); },
      onStateChange: onPlayerState,
      onError: (e) => { report.youtube = 'error ' + e.data; note([101, 150].includes(e.data) ? 'The owner of this video does not allow it outside YouTube. Try another one.' : 'YouTube could not play this video (error ' + e.data + ').'); } } });
  };
  const s = document.createElement('script'); s.src = 'https://www.youtube.com/iframe_api';
  s.onerror = () => { report.youtube = 'API blocked'; note('YouTube did not load.'); };
  document.head.append(s);
}
let holdUntil = 0; // someone just used the YouTube player itself: leave it alone until the room has heard about it
function applyVideo() {
  if (!ready || !state) return;
  noticePlayerSeek();
  if (Date.now() < holdUntil) return;
  const v = state.video, st = player.getPlayerState(), length = player.getDuration() || 0;
  if (!v.id) return;
  if (v.id === loadedId && length && target() >= length - 0.5) { if (st === YT.PlayerState.PLAYING && length - player.getCurrentTime() > 3) { selfActionAt = Date.now(); player.seekTo(length - 1, true); } return; } // the lecture is over
  if (v.id !== loadedId) { loadedId = v.id; playedFor = 0; selfActionAt = Date.now(); mark(target()); player[v.playing ? 'loadVideoById' : 'cueVideoById'](v.id, target()); return; }
  const unstarted = st === YT.PlayerState.CUED || st === -1;
  if (!(unstarted && !v.playing) && Math.abs(player.getCurrentTime() - target()) > 1.5 * Math.max(1, speed()) && st !== YT.PlayerState.BUFFERING) { selfActionAt = Date.now(); mark(target()); player.seekTo(target(), true); }
  if (v.playing && st !== YT.PlayerState.PLAYING && st !== YT.PlayerState.BUFFERING) { selfActionAt = Date.now(); player.playVideo(); }
  if (!v.playing && (st === YT.PlayerState.PLAYING || st === YT.PlayerState.BUFFERING)) { selfActionAt = Date.now(); player.pauseVideo(); }
}
// Closes a small gap by playing slightly faster or slower for a moment, which people hardly notice. Big gaps are jumped in applyVideo.
let nudging = false, behind = 0;
function closeGap() {
  const base = speed(), most = 1.5 * Math.max(1, base), gap = target() - player.getCurrentTime();
  const playing = state.video.playing && player.getPlayerState() === YT.PlayerState.PLAYING;
  if (nudging) {
    if (playing && Math.abs(gap) < most && (wanted > base ? gap > 0.1 : gap < -0.1)) return;
    nudging = false; behind = 0; return setRate(base);
  }
  setRate(base);
  behind = playing && Math.abs(gap) > 0.25 * Math.max(1, base) && Math.abs(gap) < most ? behind + 1 : 0;
  const other = Math.min(2, Math.max(0.25, base + (gap > 0 ? 0.25 : -0.25))); // YouTube goes no faster than 2x
  if (behind >= 3 && other !== base) { nudging = true; setRate(other); }
}
/* Speed. Whoever changes it in the YouTube player changes it for the room. Otherwise that player runs ahead and gets pulled back, and you hear the same words twice. */
let wanted = 1, rateSetAt = 0, playedFor = 0; // the speed I last gave the player, when, and for how long this lecture has played
function setRate(rate) {
  if (wanted === rate && (player.getPlaybackRate?.() === rate || Date.now() - rateSetAt < 1500)) return;
  wanted = rate; rateSetAt = Date.now(); player.setPlaybackRate?.(rate);
}
function noticeRate() {
  const rate = player.getPlaybackRate?.();
  // A player that just opened a lecture may come with a speed of its own. That is not someone choosing one.
  if (!rate || rate === wanted || !state.video.id || document.hidden || playedFor < 2000 || Date.now() - rateSetAt < 1500) return;
  wanted = rate;
  if (rate !== speed()) seekAll(player.getCurrentTime(), true, rate);
}
function onPlayerState(e) {
  if (e.data === YT.PlayerState.PLAYING) report.youtube = 'playing';
  if (e.data === YT.PlayerState.PAUSED) report.youtube = 'paused';
  if (e.data === YT.PlayerState.ENDED && state?.video.playing) return send({ type: 'video', playing: false, pos: player.getDuration(), ended: true });
  // Ignore changes we caused ourselves; otherwise the person pressed play or pause in the player.
  // A phone that locks, or a hidden tab, also pauses; that must not stop everyone.
  if (!state || document.hidden || Date.now() - selfActionAt < 1500) return;
  // The lecture ended for the others while this player was still on its last seconds. That is not someone pressing play.
  const length = player.getDuration() || 0;
  if (!state.video.playing && length && target() >= length - 0.5 && player.getCurrentTime() > length - 10) return;
  if (e.data === YT.PlayerState.BUFFERING && !state.video.playing) holdUntil = Date.now() + 3000; // play was pressed, the video is still loading
  const playing = e.data === YT.PlayerState.PLAYING ? true : e.data === YT.PlayerState.PAUSED ? false : null;
  if (playing !== null && playing !== state.video.playing) { holdUntil = Date.now() + 1500; send({ type: 'video', playing, pos: player.getCurrentTime() }); }
}
$('play').onclick = $('floatPlay').onclick = () => {
  if (!state) return;
  const ended = ready && player.getPlayerState() === YT.PlayerState.ENDED;
  const playing = !state.video.playing, pos = ended && playing ? 0 : ready ? player.getCurrentTime() : undefined;
  note('');
  send({ type: 'video', playing, pos });
};

/* Skipping. My own player moves at once and the room follows, so nobody waits for the server to answer. */
let pending = null; // my skips that the room has not confirmed yet: how many, and when the last was, in room time
const VIDEO_NEWS = ['skipped', 'played', 'paused', 'changed', 'continued', 'started', 'reached', 'finished', 'sped'];
const mark = (t) => { lastT = t; lastSeen = Date.now(); };
function seekAll(pos, alreadyThere = false, rate = speed()) {
  if (!state) return;
  const length = ready ? player.getDuration() || 0 : 0;
  pos = Math.max(0, length ? Math.min(pos, length - 1) : pos);
  pending = { id: state.video.id, at: Date.now() + offset, left: (pending?.id === state.video.id ? pending.left : 0) + 1 };
  state.video = { ...state.video, pos, rate, at: pending.at };
  blockedFor = 0; nudging = false; behind = 0;
  if (ready) { mark(pos); selfActionAt = Date.now(); if (!alreadyThere) player.seekTo(pos, true); setRate(rate); }
  showBar(pos);
  send({ type: 'video', pos, rate });
}
// Someone used YouTube's own bar or keys inside the video. A video that is only loading stays where it was, so that is not a skip.
function noticePlayerSeek() {
  const st = player.getPlayerState(), since = Date.now() - lastSeen;
  if (document.hidden || dragging || Date.now() - selfActionAt < 2500 || since > 3000 || ![1, 2, 3].includes(st)) return;
  const t = player.getCurrentTime() || 0;
  if (t < lastT - 2 || t > lastT + since / 1000 * (Math.max(speed(), wanted) + 0.3) + 2) { if (Math.abs(t - target()) > 2) seekAll(t, true); else mark(t); }
}
const bar = $('seek');
function showBar(t) {
  const length = player?.getDuration?.() || 0;
  if (length) bar.max = Math.floor(length);
  bar.value = t;
  bar.style.setProperty('--p', (bar.max > 0 ? Math.min(100, t / bar.max * 100) : 0) + '%');
  $('time').textContent = fmt(t) + ' / ' + fmt(length);
}
bar.onpointerdown = () => { dragging = true; };
bar.onpointerup = bar.onpointercancel = () => setTimeout(() => { dragging = false; }, 150);
bar.oninput = () => { dragging = true; bar.style.setProperty('--p', +bar.value / bar.max * 100 + '%'); $('time').textContent = fmt(+bar.value); };
bar.onchange = () => { dragging = false; seekAll(+bar.value); };
bar.onkeydown = (e) => {
  const step = { ArrowLeft: -10, ArrowRight: 10, ArrowDown: -10, ArrowUp: 10, PageDown: -60, PageUp: 60 }[e.key];
  if (step) { e.preventDefault(); seekAll(target() + step); }
};
// Shows the time under the pointer, so you can see where a click will take everyone.
$('line').onpointermove = (e) => {
  const r = bar.getBoundingClientRect(), x = Math.max(0, Math.min(1, (e.clientX - r.left - 9) / (r.width - 18)));
  $('peek').hidden = false; $('peek').style.left = 9 + x * (r.width - 18) + 'px'; $('peek').textContent = fmt(Math.round(x * bar.max));
};
$('line').onpointerleave = () => { $('peek').hidden = true; };
for (const [id, step] of [['back10', -10], ['fwd10', 10], ['floatBack', -10], ['floatFwd', 10]]) $(id).onclick = () => seekAll(target() + step);
// Takes whatever people copy: address bar, share button, phone app, with or without extra text.
function readLink(text) {
  text = text.trim();
  if (!text) return { error: 'Paste a YouTube link first.' };
  if (/^[\w-]{11}$/.test(text)) return { id: text, start: 0 };
  let u;
  try { u = new URL(text.match(/https?:\/\/\S+/i)?.[0] || 'https://' + text.split(/\s/)[0]); } catch { return { error: "That's not a YouTube link." }; }
  const host = u.hostname.toLowerCase(), parts = u.pathname.split('/').filter(Boolean);
  const short = host === 'youtu.be', tube = /(^|\.)youtube(-nocookie)?\.com$/.test(host);
  if (!short && !tube) return { error: "That's not a YouTube link." };
  const id = short ? parts[0] : u.searchParams.get('v') || (['embed', 'live', 'shorts', 'v'].includes(parts[0]) ? parts[1] : '');
  if (!/^[\w-]{11}$/.test(id || '')) {
    return { error: u.searchParams.has('list') ? "That's a link to a whole playlist. Open one video from it and paste that link." : 'That link opens YouTube, but not a video. Open the video and copy its link.' };
  }
  const t = u.searchParams.get('t') || u.searchParams.get('start') || '', hms = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s?)?$/.exec(t);
  return { id, start: hms ? (+hms[1] || 0) * 3600 + (+hms[2] || 0) * 60 + (+hms[3] || 0) : 0 };
}
$('change').onsubmit = (e) => {
  e.preventDefault();
  const { id, start, error } = readLink($('link').value);
  if (error) { note(error); $('link').focus(); return; }
  note(''); $('link').value = '';
  send({ type: 'video', id, pos: start, playing: true });
};

/* Calls: one direct connection per friend */
const tileOf = (pid) => { const q = `[data-pid="${CSS.escape(pid)}"]`; return document.querySelector(q) || pipWin?.document.querySelector(q); };
function tile(pid, name, stream) {
  let el = tileOf(pid);
  if (!el) {
    el = document.createElement('div'); el.className = 'cam' + (pid === 'me' ? ' me' : ''); el.dataset.pid = pid;
    const v = document.createElement('video'); v.autoplay = true; v.playsInline = true; v.muted = pid === 'me';
    const face = document.createElement('div'); face.className = 'face';
    const quiet = document.createElement('em'); quiet.className = 'quiet'; quiet.title = 'Muted'; quiet.innerHTML = ICONS.micOff; quiet.hidden = true;
    el.append(v, face, document.createElement('span'), document.createElement('i'), quiet); $cams.append(el);
    if (pid === 'me' && local) el.append(myControls());
  }
  const shown = pid === 'me' ? 'You' : name;
  el.querySelector('span').textContent = shown;
  if (el.dataset.face !== name) { el.dataset.face = name; el.querySelector('.face').innerHTML = avatar(name); }
  if (stream) el.querySelector('video').srcObject = stream;
  return el;
}
/* A drawn face instead of a black box when someone's camera is off. Colours come from the name, so each friend looks different. */
const ICONS = {
  mic: '<svg viewBox="0 0 24 24"><rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5.5 11.5a6.5 6.5 0 0 0 13 0M12 18v3"/></svg>',
  micOff: '<svg viewBox="0 0 24 24"><rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5.5 11.5a6.5 6.5 0 0 0 13 0M12 18v3M4 4l16 16"/></svg>',
  cam: '<svg viewBox="0 0 24 24"><rect x="3" y="6.5" width="12.5" height="11" rx="2.5"/><path d="m15.5 10.5 5.5-3v9l-5.5-3"/></svg>',
  camOff: '<svg viewBox="0 0 24 24"><rect x="3" y="6.5" width="12.5" height="11" rx="2.5"/><path d="m15.5 10.5 5.5-3v9l-5.5-3M3 4l18 17"/></svg>',
};
function avatar(name) {
  let h = 0; for (const c of name || '?') h = (h * 31 + c.codePointAt(0)) >>> 0;
  const pick = (list) => list[(h = (h * 1103515245 + 12345) >>> 0) % list.length];
  const back = pick(['#24384a', '#2f3b2a', '#3d2f3f', '#3b3423', '#22383a']), skin = pick(['#f1c7a5', '#e0ac82', '#c68c62', '#9c6644', '#7a4e33']);
  const hair = pick(['#2c1d19', '#4a3326', '#1d1614', '#6b4a2b']), shirt = pick(['#a5cdea', '#f2a7a0', '#f4d06f', '#9fd3a8', '#c8b6e8']);
  return `<svg viewBox="-17 0 134 100" preserveAspectRatio="xMidYMax slice" aria-hidden="true"><rect x="-17" width="134" height="100" fill="${back}"/>`
    + `<path d="M10 100c3-19 19-27 40-27s37 8 40 27z" fill="${shirt}"/><path d="M43 60h14v15c-4 5-10 5-14 0z" fill="${skin}" opacity=".85"/>`
    + `<circle cx="50" cy="45" r="18" fill="${skin}"/><path d="M31.5 45c-2-15 7-24 18.5-24s20.5 9 18.5 24c-1.5-6-5-10-9-11-6 3-14 3-20 1-4 2-7 5-8 10z" fill="${hair}"/>`
    + `<circle cx="43" cy="47" r="2.2" fill="#2c1d19"/><circle cx="57" cy="47" r="2.2" fill="#2c1d19"/><path d="M44 55c4 3.4 8 3.4 12 0" fill="none" stroke="#5a3322" stroke-width="2.2" stroke-linecap="round"/></svg>`;
}
const micOn = () => !!local?.getAudioTracks()[0]?.enabled;
const camOn = () => !!local?.getVideoTracks()[0]?.enabled;
// Mic and camera buttons sit on your own picture, as in video call apps.
function myControls() {
  const bar = document.createElement('div'); bar.className = 'mine';
  const make = (kind) => {
    const b = document.createElement('button'); b.type = 'button'; b.id = kind;
    b.onclick = () => { const t = kind === 'mic' ? local.getAudioTracks()[0] : local.getVideoTracks()[0]; if (!t) return; t.enabled = !t.enabled; showMine(); send({ type: 'media', mic: micOn(), cam: camOn() }); };
    return b;
  };
  bar.append(make('mic'), make('cam'));
  return bar;
}
function showMine() {
  const el = tileOf('me');
  if (!el) return;
  const mic = el.querySelector('#mic'), cam = el.querySelector('#cam');
  if (mic) { mic.innerHTML = micOn() ? ICONS.mic : ICONS.micOff; mic.classList.toggle('off', !micOn()); mic.title = micOn() ? 'Mute' : 'Unmute'; mic.setAttribute('aria-label', mic.title); }
  if (cam) { cam.innerHTML = camOn() ? ICONS.cam : ICONS.camOff; cam.classList.toggle('off', !camOn()); cam.title = camOn() ? 'Turn camera off' : 'Turn camera on'; cam.setAttribute('aria-label', cam.title); }
  el.classList.toggle('nocam', !camOn());
  el.querySelector('.quiet').hidden = micOn() || !local;
}
// Friends: what their mic and camera are doing comes with the room state.
function showMedia() {
  for (const m of state.members) {
    if (m.pid === me.pid) continue;
    const el = tileOf(m.pid);
    if (!el) continue;
    el.classList.toggle('nocam', m.cam === false);
    el.querySelector('.quiet').hidden = m.mic !== false;
  }
}
function peer(pid) {
  if (peers.has(pid)) return peers.get(pid);
  const pc = new RTCPeerConnection({ iceServers: ice }), name = member(pid)?.name || 'Friend';
  const p = { pc, name, polite: me.pid > pid, making: false, ignoring: false, failed: 0, screenId: null, screenSender: null, el: tile(pid, name) };
  peers.set(pid, p);
  pc.ontrack = (e) => {
    const s = e.streams[0];
    if (s && s.id === p.screenId) { if (watching === pid) $('screen').srcObject = s; } else tile(pid, name, s);
  };
  pc.onicecandidate = (e) => e.candidate && send({ type: 'signal', to: pid, data: { candidate: e.candidate } });
  pc.onnegotiationneeded = async () => {
    try { p.making = true; await pc.setLocalDescription(); send({ type: 'signal', to: pid, data: { description: pc.localDescription } }); } finally { p.making = false; }
  };
  pc.onconnectionstatechange = () => {
    if (pc.connectionState === 'connected') { p.failed = 0; return; }
    if (pc.connectionState !== 'failed') return;
    p.failed++;
    if (p.failed <= 2) pc.restartIce();
    else note('Could not connect the call with ' + name + '. Your networks block direct calls. One of you could try another Wi-Fi or a hotspot.');
  };
  if (local) for (const t of local.getTracks()) pc.addTrack(t, local);
  else if (!p.polite) { pc.addTransceiver('audio', { direction: 'recvonly' }); pc.addTransceiver('video', { direction: 'recvonly' }); }
  return p;
}
let signals = Promise.resolve();
async function onSignal({ from, data }) {
  if (!member(from)) return;
  const p = peer(from), { pc } = p;
  try {
    if ('watch' in data) return data.watch ? sendScreen(from, p) : unsendScreen(p);
    if (data.screenId) { p.screenId = data.screenId; return; }
    if (data.description) {
      const clash = data.description.type === 'offer' && (p.making || pc.signalingState !== 'stable');
      p.ignoring = !p.polite && clash;
      if (p.ignoring) return;
      await pc.setRemoteDescription(data.description);
      if (data.description.type === 'offer') { await pc.setLocalDescription(); send({ type: 'signal', to: from, data: { description: pc.localDescription } }); }
    } else if (data.candidate) await pc.addIceCandidate(data.candidate);
  } catch (e) { if (!p.ignoring) note('Call problem: ' + e.message); }
}
function dropPeer(pid) { const p = peers.get(pid); p.pc.close(); p.el.remove(); peers.delete(pid); if (watching === pid) watch(null); }

/* Webcams in their own small window, for people who code in another app */
const $cams = $('cams'), camsHome = document.createComment('cams');
$cams.before(camsHome);
let pipWin = null;

/* The bar between the lecture and the webcams. Down makes the webcams smaller and gives the room to the lecture. */
const CAMS_LEAST = 64;
let camsTall = 0; // 0 is the usual size
try { camsTall = +localStorage.getItem('camsTall') || 0; } catch {}
function sizeCams() {
  const on = camsTall > 0 && !pipWin && myMode === 'split', n = $cams.children.length;
  document.body.classList.toggle('camsized', on);
  if (!on || !n) return document.body.classList.remove('camsmall');
  // The biggest 4:3 pictures that fit, in however many rows suit best.
  const tall = Math.min(camsTall, innerHeight * 0.6), width = $cams.clientWidth;
  let best = 0;
  for (let cols = 1; cols <= n; cols++) {
    const rows = Math.ceil(n / cols);
    best = Math.max(best, Math.min((width - 8 * (cols - 1)) / cols, (tall - 8 * (rows - 1)) / rows * 4 / 3));
  }
  best = Math.floor(Math.max(CAMS_LEAST * 4 / 3, best));
  document.body.style.setProperty('--camw', best + 'px');
  document.body.style.setProperty('--camsh', tall + 'px');
  document.body.classList.toggle('camsmall', best < 130);
}
function setCams(tall) {
  // Upwards it stops when the lecture has reached its smallest size.
  const most = $cams.offsetHeight + Math.max(0, $('player').offsetHeight - 200);
  camsTall = tall && Math.round(Math.max(CAMS_LEAST, Math.min(tall, most)));
  sizeCams();
  try { localStorage.setItem('camsTall', camsTall); } catch {}
}
let camsFrom = null;
$('camGrip').onpointerdown = (e) => { $('camGrip').setPointerCapture(e.pointerId); camsFrom = e.clientY + $cams.offsetHeight; };
$('camGrip').onpointermove = (e) => { if ($('camGrip').hasPointerCapture(e.pointerId)) setCams(Math.max(CAMS_LEAST, camsFrom - e.clientY)); };
$('camGrip').ondblclick = () => setCams(0);
$('camGrip').onkeydown = (e) => {
  const step = { ArrowUp: 16, ArrowDown: -16 }[e.key];
  if (step) { e.preventDefault(); setCams(Math.max(CAMS_LEAST, $cams.offsetHeight + step)); }
};
new MutationObserver(sizeCams).observe($cams, { childList: true });
new ResizeObserver(sizeCams).observe($('app'));
if (!window.documentPictureInPicture) $('float').hidden = true;
$('float').onclick = async () => {
  if (pipWin) return pipWin.close();
  try {
    pipWin = await documentPictureInPicture.requestWindow({ width: 420, height: 150 });
    pipWin.document.title = 'Webcams';
    const css = pipWin.document.createElement('link'); css.rel = 'stylesheet'; css.href = location.origin + '/style.css'; pipWin.document.head.append(css);
    pipWin.document.body.append($cams);
    showMode();
    Object.assign($cams.style, { height: '100vh', maxHeight: 'none' });
    $('float').textContent = 'Put webcams back';
    pipWin.addEventListener('pagehide', () => { Object.assign($cams.style, { height: '', maxHeight: '' }); camsHome.after($cams); pipWin = null; $('float').textContent = 'Keep webcams on top'; showMode(); for (const v of $cams.querySelectorAll('video')) v.play().catch(() => {}); });
  } catch (e) { pipWin = null; note('Could not pop out the webcams: ' + e.message); }
};

let blockedFor = 0, remembered = 0;
/* Twice a second: follow the room, notice seeks made in the player, update the report */
setInterval(() => {
  const now = Date.now(), gap = lastTick ? now - lastTick : 500;
  lastTick = now;
  report.biggestGapMs = Math.max(report.biggestGapMs, gap);
  if (document.hidden) report.hiddenFor += gap;
  showTaskTime();
  if (ready && state) {
    if (player.getPlayerState() === 1) playedFor += gap;
    noticeRate(); applyVideo(); closeGap();
    const t = player.getCurrentTime() || 0, st = player.getPlayerState();
    mark(t);
    // Some browsers, mostly on phones, only start a video after a tap on it.
    blockedFor = state.video.playing && [-1, 5].includes(st) && !document.hidden ? blockedFor + gap : 0;
    if (blockedFor > 5000 && !$('note').textContent) note('Tap play on the video once, so your browser lets it start.');
    if (st === 1 && $('note').textContent.startsWith('Tap play')) note('');
    $('title').textContent = player.getVideoData?.()?.title || '';
    if (!dragging) showBar(t);
    if (now - remembered > 10000) { remembered = now; rememberRoom(); }
    showMarks(player.getDuration() || 0);
  }
  $('report').textContent = [
    'YouTube:         ' + (canPlay ? report.youtube : 'formats missing in this browser'),
    'Behind the room: ' + (ready && state ? Math.abs(player.getCurrentTime() - target()).toFixed(1) + 's' : '-'),
    'Camera and mic:  ' + report.camera,
    'Calls:           ' + ([...peers.values()].map((p) => p.name + ' ' + p.pc.connectionState).join(', ') || 'nobody else here'),
    'Longest freeze:  ' + report.biggestGapMs + 'ms',
  ].join('\n');
}, 500);
