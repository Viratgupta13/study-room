const $ = (id) => document.getElementById(id);
const newCode = () => [...crypto.getRandomValues(new Uint8Array(20))].map((n) => 'abcdefghjkmnpqrstuvwxyz23456789'[n % 31]).join('');
const me = { pid: '', key: crypto.randomUUID(), name: '', room: '' };
const linkRoom = () => { const r = new URLSearchParams(location.hash.slice(1)).get('room') || ''; return /^[\w-]{16,64}$/.test(r) ? r : ''; };
function showJoin() {
  const invited = !!linkRoom();
  if (invited) $('joinInfo').textContent = 'A friend invited you to their study room. Enter your name to join.';
  $('go').textContent = invited ? 'Join with camera' : 'Create a room';
  $('nocam').textContent = invited ? 'Join without camera' : 'Create without camera';
  if (!invited && location.hash.length > 1) $('joinNote').textContent = 'That invite link is not complete. Ask your friend to copy it again, or create a new room.';
}
showJoin();
try { $('name').value = localStorage.getItem('name') || ''; } catch {}
addEventListener('hashchange', () => { if (linkRoom() !== me.room) location.reload(); }); // another invite opened in this tab

let state = null, offset = 0, ice = [], local = null, player = null, ready = false;
let following = true, myMode = 'split', loadedId = null, selfActionAt = 0, lastT = 0, lastTick = 0, dragging = false;
let screen = null, watching = null; // my shared screen, and whose screen I am watching
const peers = new Map();
const report = { youtube: 'loading', camera: 'not asked', biggestGapMs: 0, hiddenFor: 0 };
const fmt = (s) => { s = Math.max(0, Math.floor(s)); const h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60; return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(s % 60).padStart(2, '0'); };
const note = (t) => { $('note').textContent = t; };
const member = (pid) => state?.members.find((m) => m.pid === pid);
const label = (id, icon, text, cls = '') => { const b = $(id); b.className = cls; b.querySelector('use').setAttribute('href', '#i-' + icon); b.querySelector('span').textContent = text; b.setAttribute('aria-label', text); };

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
  $('join').hidden = true;
  for (const id of ['top', 'app', 'grip', 'stage']) $(id).hidden = false;
  startLayout();
  if (withCam) {
    try {
      if (!navigator.mediaDevices) throw new DOMException('', 'NotSupportedError');
      local = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true }, video: { width: 320, height: 240, frameRate: 15 } });
      report.camera = 'working';
    } catch (e) { report.camera = e.name; lasting = e.name === 'NotAllowedError' ? 'Camera and mic are blocked. Allow them from the icon beside the address, then reload.' : 'Camera or mic did not start (' + e.name + '). You can still watch and share your screen.'; note(lasting); }
  }
  if (!local) { $('mic').hidden = true; $('cam').hidden = true; }
  if (!navigator.mediaDevices?.getDisplayMedia) $('share').hidden = true;
  tile('me', me.name, local);
  connect();
  loadYouTube();
}

/* Connection to the room. Comes back by itself after a lost network, a sleeping laptop or an update of the site. */
let socket = null, tries = 0, lasting = '', joinSentAt = 0, pingAt = 0, heardAt = 0;
function connect() {
  const ws = new WebSocket(location.origin.replace(/^http/, 'ws') + '/ws?room=' + me.room);
  socket = ws;
  ws.onopen = () => {
    joinSentAt = heardAt = Date.now(); pingAt = 0;
    send({ type: 'join', name: me.name, key: me.key, mode: myMode, status: member(me.pid)?.status, screen: !!screen });
  };
  ws.onmessage = (e) => {
    if (ws !== socket) return;
    heardAt = Date.now();
    if (e.data === 'pong') return;
    const msg = JSON.parse(e.data);
    if (msg.type === 'hello') {
      // The room sees this as a new person, so calls are set up again from scratch.
      for (const pid of [...peers.keys()]) dropPeer(pid);
      me.pid = msg.pid; ice = msg.ice; tries = 0; offset = msg.now - (joinSentAt + Date.now()) / 2;
      note(canPlay ? lasting : NO_PLAY);
    } else if (msg.type === 'state') onState(msg);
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
  for (const id of ['top', 'app', 'grip', 'stage']) $(id).hidden = true;
  $('join').hidden = false; $('go').hidden = true; $('nocam').hidden = true;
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
  $cams.onpointerdown = (e) => { if (myMode !== 'code' || pipWin) return; const r = $cams.getBoundingClientRect(); grab = [e.clientX - r.left, e.clientY - r.top]; $cams.setPointerCapture(e.pointerId); };
  $cams.onpointermove = (e) => { if (!grab) return; spot = [Math.max(0, Math.min(innerWidth - $cams.offsetWidth, e.clientX - grab[0])), Math.max(52, Math.min(innerHeight - $cams.offsetHeight, e.clientY - grab[1]))]; showMode(); };
  $cams.onpointerup = $cams.onpointercancel = () => { grab = null; };
  showMode();
}
function showMode() {
  const left = myMode === 'split' ? split : 0;
  document.body.style.setProperty('--split', left + '%');
  document.body.classList.toggle('alone', !left);
  const moved = myMode === 'code' && spot && !pipWin;
  Object.assign($cams.style, { left: moved ? spot[0] + 'px' : '', top: moved ? spot[1] + 'px' : '', right: moved ? 'auto' : '', bottom: moved ? 'auto' : '' });
  for (const b of $('modes').children) b.setAttribute('aria-pressed', b.dataset.set === myMode);
}
function setMode(mode) {
  const was = myMode; myMode = mode; document.body.dataset.mode = mode;
  // While the video is out of view it must not keep playing, so this person stops following the room.
  if (mode === 'code' && was !== 'code') { following = false; $('choice').hidden = true; if (ready) { selfActionAt = Date.now(); player.pauseVideo(); } }
  if (mode === 'split' && was === 'code') {
    if (ready && Math.abs(player.getCurrentTime() - target()) > 3) $('choice').hidden = false;
    else following = true;
  }
  showMode();
}
$('catchup').onclick = () => { following = true; $('choice').hidden = true; applyVideo(); };
$('own').onclick = () => { $('choice').hidden = true; selfActionAt = Date.now(); player.playVideo(); note('You are watching at your own pace. Press play below the video to bring everyone to your spot.'); };

/* Shared state */
function onState(s) {
  state = s;
  const mine = member(me.pid);
  if (mine && mine.mode !== myMode) setMode(mine.mode);
  for (const m of s.members) if (m.pid !== me.pid) { tile(m.pid, m.name); peer(m.pid); }
  for (const pid of [...peers.keys()]) if (!member(pid)) dropPeer(pid);
  if (watching && !member(watching)?.screen) { const n = peers.get(watching)?.name || 'Your friend'; watch(null); note(n + ' stopped sharing.'); }
  $('names').textContent = s.members.length > 1 ? s.members.map((m) => (m.pid === me.pid ? 'You' : m.name)).join(', ') : 'Only you are here so far';
  if ($('invite').className !== inviteClass()) $('invite').className = inviteClass();
  $('play').querySelector('use').setAttribute('href', s.video.playing ? '#i-pause' : '#i-play');
  $('play').setAttribute('aria-label', s.video.playing ? 'Pause for everyone' : 'Play for everyone');
  label('stuck', 'hand', mine?.status === 'Stuck' ? 'Not stuck any more' : "I'm stuck", mine?.status === 'Stuck' ? 'on' : '');
  for (const m of s.members) {
    const badge = tileOf(m.pid === me.pid ? 'me' : m.pid)?.querySelector('i');
    if (badge) { badge.textContent = ['Stuck', 'Done'].includes(m.status) ? m.status : ''; badge.className = m.status; }
  }
  showScreens();
  applyVideo();
}
$('stuck').onclick = () => send({ type: 'status', status: member(me.pid)?.status === 'Stuck' ? (myMode === 'code' ? 'Coding' : 'Watching') : 'Stuck' });

/* Screens: nothing is sent until someone asks to watch, and nobody's screen opens by itself. */
function showScreens() {
  const sharing = state.members.filter((m) => m.screen && m.pid !== me.pid);
  $('stageText').textContent = sharing.length ? 'Choose whose screen you want to see.' : 'Press Share screen to show your code. When a friend shares theirs, you can open it here.';
  $('people').replaceChildren(...state.members.filter((m) => m.pid !== me.pid).map((m) => {
    const row = document.createElement('div'), name = document.createElement('span');
    name.textContent = m.name;
    const info = document.createElement('small'); info.textContent = 'Not sharing';
    row.append(name, m.screen ? watchButton(m, 'main watch') : info);
    return row;
  }));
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

$('share').onclick = () => (screen ? stopShare() : startShare());
async function startShare() {
  let s;
  try {
    s = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: 12 }, audio: false });
  } catch (e) { if (e.name !== 'NotAllowedError') note('Screen sharing did not start (' + e.name + ').'); else note('Nothing is being shared. If you did not cancel it, allow your browser to record the screen in the privacy settings of your computer.'); return; }
  const track = s.getVideoTracks()[0];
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
const target = () => { const v = state.video; return v.playing ? v.pos + (Date.now() + offset - v.at) / 1000 : v.pos; };
const canPlay = !!window.MediaSource && ['audio/mp4; codecs="mp4a.40.2"', 'audio/webm; codecs="opus"'].some((t) => MediaSource.isTypeSupported(t));
function loadYouTube() {
  if (!canPlay) note(NO_PLAY);
  window.onYouTubeIframeAPIReady = () => {
    loadedId = state?.video.id || 'rfscVS0vtbw';
    player = new YT.Player('yt', { videoId: loadedId, playerVars: { playsinline: 1, rel: 0 }, events: {
      onReady: () => { ready = true; report.youtube = 'loaded'; applyVideo(); },
      onStateChange: onPlayerState,
      onError: (e) => { report.youtube = 'error ' + e.data; note([101, 150].includes(e.data) ? 'The owner of this video does not allow it outside YouTube. Try another one.' : 'YouTube could not play this video (error ' + e.data + ').'); } } });
  };
  const s = document.createElement('script'); s.src = 'https://www.youtube.com/iframe_api';
  s.onerror = () => { report.youtube = 'API blocked'; note('YouTube did not load.'); };
  document.head.append(s);
}
function applyVideo() {
  if (!ready || !state || !following) return;
  const v = state.video, st = player.getPlayerState(), length = player.getDuration() || 0;
  if (v.id === loadedId && length && target() >= length - 0.5) { if (st === YT.PlayerState.PLAYING && length - player.getCurrentTime() > 3) { selfActionAt = Date.now(); player.seekTo(length - 1, true); } return; } // the lecture is over
  if (v.id !== loadedId) { loadedId = v.id; selfActionAt = Date.now(); lastT = target(); player[v.playing ? 'loadVideoById' : 'cueVideoById'](v.id, target()); return; }
  const unstarted = st === YT.PlayerState.CUED || st === -1;
  if (!(unstarted && !v.playing) && Math.abs(player.getCurrentTime() - target()) > 1.5 && st !== YT.PlayerState.BUFFERING) { selfActionAt = Date.now(); lastT = target(); player.seekTo(target(), true); }
  if (v.playing && st !== YT.PlayerState.PLAYING && st !== YT.PlayerState.BUFFERING) { selfActionAt = Date.now(); player.playVideo(); }
  if (!v.playing && (st === YT.PlayerState.PLAYING || st === YT.PlayerState.BUFFERING)) { selfActionAt = Date.now(); player.pauseVideo(); }
}
function onPlayerState(e) {
  if (e.data === YT.PlayerState.PLAYING) report.youtube = 'playing';
  if (e.data === YT.PlayerState.PAUSED) report.youtube = 'paused';
  if (e.data === YT.PlayerState.ENDED && following && state?.video.playing) return send({ type: 'video', playing: false, pos: player.getDuration() });
  // Ignore changes we caused ourselves; otherwise the person pressed play or pause in the player.
  if (!following || !state || Date.now() - selfActionAt < 1500) return;
  const playing = e.data === YT.PlayerState.PLAYING ? true : e.data === YT.PlayerState.PAUSED ? false : null;
  if (playing !== null && playing !== state.video.playing) send({ type: 'video', playing, pos: player.getCurrentTime() });
}
$('play').onclick = () => {
  if (!state) return;
  const ended = ready && player.getPlayerState() === YT.PlayerState.ENDED;
  const playing = !state.video.playing, pos = ended && playing ? 0 : ready ? player.getCurrentTime() : undefined;
  following = true; $('choice').hidden = true; note('');
  send({ type: 'video', playing, pos });
};
$('seek').oninput = () => { dragging = true; $('time').textContent = fmt(+$('seek').value); };
$('seek').onchange = () => { dragging = false; blockedFor = 0; following = true; send({ type: 'video', pos: +$('seek').value }); };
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
  note(''); $('link').value = ''; following = true; $('choice').hidden = true;
  send({ type: 'video', id, pos: start, playing: true });
};

/* Calls: one direct connection per friend */
const tileOf = (pid) => { const q = `[data-pid="${CSS.escape(pid)}"]`; return document.querySelector(q) || pipWin?.document.querySelector(q); };
function tile(pid, name, stream) {
  let el = tileOf(pid);
  if (!el) {
    el = document.createElement('div'); el.className = 'cam' + (pid === 'me' ? ' me' : ''); el.dataset.pid = pid;
    const v = document.createElement('video'); v.autoplay = true; v.playsInline = true; v.muted = pid === 'me';
    el.append(v, document.createElement('span'), document.createElement('i')); $cams.append(el);
  }
  el.querySelector('span').textContent = pid === 'me' ? 'You' : name;
  if (stream) el.querySelector('video').srcObject = stream;
  return el;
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
$('mic').onclick = () => { const t = local.getAudioTracks()[0]; t.enabled = !t.enabled; label('mic', 'mic', t.enabled ? 'Mute' : 'Unmute', t.enabled ? '' : 'off'); };
$('cam').onclick = () => { const t = local.getVideoTracks()[0]; t.enabled = !t.enabled; label('cam', 'cam', t.enabled ? 'Camera off' : 'Camera on', t.enabled ? '' : 'off'); };

/* Webcams in their own small window, for people who code in another app */
const $cams = $('cams'), camsHome = document.createComment('cams');
$cams.before(camsHome);
let pipWin = null;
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

let blockedFor = 0;
/* Twice a second: follow the room, notice seeks made in the player, update the report */
setInterval(() => {
  const now = Date.now(), gap = lastTick ? now - lastTick : 500;
  lastTick = now;
  report.biggestGapMs = Math.max(report.biggestGapMs, gap);
  if (document.hidden) report.hiddenFor += gap;
  if (ready && state) {
    const t = player.getCurrentTime() || 0, st = player.getPlayerState();
    const expected = lastT + (st === YT.PlayerState.PLAYING ? gap / 1000 : 0);
    const quiet = now - selfActionAt > 2500 && gap < 1500;
    if (following && quiet && (st === 1 || st === 2) && Math.abs(t - expected) > 4) send({ type: 'video', pos: t });
    else applyVideo();
    lastT = player.getCurrentTime() || 0;
    // Some browsers, mostly on phones, only start a video after a tap on it.
    blockedFor = following && state.video.playing && [-1, 5].includes(st) && !document.hidden ? blockedFor + gap : 0;
    if (blockedFor > 5000 && !$('note').textContent) note('Tap play on the video once, so your browser lets it start.');
    if (st === 1 && $('note').textContent.startsWith('Tap play')) note('');
    $('title').textContent = player.getVideoData?.()?.title || '';
    if (!dragging) { $('seek').max = Math.floor(player.getDuration() || 100); $('seek').value = t; $('time').textContent = fmt(t) + ' / ' + fmt(player.getDuration() || 0); }
  }
  $('report').textContent = [
    'YouTube:         ' + (canPlay ? report.youtube : 'formats missing in this browser'),
    'Behind the room: ' + (ready && state ? Math.abs(player.getCurrentTime() - target()).toFixed(1) + 's' : '-'),
    'Camera and mic:  ' + report.camera,
    'Calls:           ' + ([...peers.values()].map((p) => p.name + ' ' + p.pc.connectionState).join(', ') || 'nobody else here'),
    'Longest freeze:  ' + report.biggestGapMs + 'ms',
  ].join('\n');
}, 500);
