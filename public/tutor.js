// The AI tutor panel. It is personal: what you ask is not shown to the others in the room.
// It uses the room page's own state (room.js): the video, where you are in it, and the VS Code beside it.
(() => {
  const ai = $('ai'), log = $('aiLog');
  const chat = []; // what was said, sent along so follow-up questions make sense
  const notesFor = new Map(); // video id -> notes, or a promise while they are made
  let tab = 'ask', style = 'short', busy = false, exercise = null;

  const now = () => (ready && player?.getCurrentTime ? player.getCurrentTime() || 0 : state ? target() : 0);
  const videoId = () => state?.video.id;
  const length = () => (ready && player?.getDuration?.()) || 0;
  const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };

  const NO_VIDEO = 'Open a lecture first: paste a YouTube link above the video.';
  async function call(action, extra = {}) {
    if (!videoId()) throw new Error(NO_VIDEO);
    const r = await fetch('/api/ai', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action, video: videoId(), at: Math.floor(now()), length: Math.floor(length()), ...extra }) });
    const data = await r.json().catch(() => ({ error: 'The tutor did not answer. Check your connection.' }));
    if (!r.ok || data.error) throw new Error(data.error || 'The tutor did not answer.');
    if (Number.isFinite(data.left)) $('aiLeft').textContent = data.left + ' questions left today.';
    return data;
  }

  /* A small, safe Markdown: the text is escaped first, so an answer can never add its own HTML. */
  const esc = (t) => t.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const seconds = (t) => t.split(':').reduce((a, b) => a * 60 + Number(b), 0);
  const inline = (t) => esc(t)
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>')
    .replace(/\[?\[(\d{1,2}(?::\d{2}){1,2})\]\]?/g, (m, t) => `<button class="ts" data-t="${seconds(t)}" title="Jump here for everyone">${t}</button>`);
  function md(text) {
    const box = el('div', 'md'), parts = String(text).split(/```[\w+#-]*\n?/);
    parts.forEach((part, i) => {
      if (i % 2) {
        const pre = el('pre'), code = el('code', '', part.replace(/\n$/, '')), copy = el('button', 'copy', 'Copy');
        copy.onclick = () => { navigator.clipboard?.writeText(code.textContent); copy.textContent = 'Copied'; setTimeout(() => { copy.textContent = 'Copy'; }, 1500); };
        pre.append(code, copy); return box.append(pre);
      }
      let list = null;
      for (const line of part.split('\n')) {
        const item = line.match(/^\s*(?:[-*]|\d+[.)])\s+(.*)/), head = line.match(/^#{1,4}\s+(.*)/);
        if (item) { if (!list) box.append(list = el(/^\s*\d/.test(line) ? 'ol' : 'ul')); const li = el('li'); li.innerHTML = inline(item[1]); list.append(li); continue; }
        list = null;
        if (!line.trim() || /^\s*([-*_])\1{2,}\s*$/.test(line)) continue; // blank lines and --- dividers
        const p = el(head ? 'h4' : 'p'); p.innerHTML = inline(head ? head[1] : line); box.append(p);
      }
    });
    return box;
  }
  // Times in answers take everyone to that moment, the same as the seek bar.
  ai.addEventListener('click', (e) => { const b = e.target.closest('.ts'); if (b) seekAll(Number(b.dataset.t)); });

  /* Open and close */
  const setOpen = (open) => {
    ai.hidden = !open; document.body.classList.toggle('ai-open', open);
    $('aiOpen').setAttribute('aria-pressed', open); $('aiOpen').classList.toggle('on', open);
    showMode();
    if (open) { show(tab); loadNotes(); if (tab === 'ask') $('aiInput').focus(); }
  };
  $('aiOpen').onclick = () => setOpen(ai.hidden);
  $('aiClose').onclick = () => setOpen(false);
  addEventListener('keydown', (e) => { if (e.key === 'Escape' && !ai.hidden && ai.contains(document.activeElement)) setOpen(false); });

  function show(name) {
    tab = name;
    for (const b of $('aiTabs').children) b.setAttribute('aria-selected', b.dataset.tab === name);
    $('aiAsk').hidden = name !== 'ask'; $('aiNotes').hidden = name !== 'notes'; $('aiPractice').hidden = name !== 'practice';
    if (name === 'notes') drawMap();
  }
  for (const b of $('aiTabs').children) b.onclick = () => show(b.dataset.tab);

  /* Ask */
  function say(who, content) {
    log.querySelector('.aiHello')?.remove();
    const m = el('div', 'msg ' + who);
    if (typeof content === 'string') m.append(who === 'ai' ? md(content) : el('p', '', content)); else m.append(content);
    log.append(m); log.scrollTop = log.scrollHeight;
    return m;
  }
  const thinking = (what) => { const m = say('ai wait', el('p', '', what)); m.setAttribute('aria-busy', 'true'); return m; };
  async function ask(action, question, extra) {
    if (busy) return;
    if (!videoId()) { say('ai error', NO_VIDEO); return; }
    busy = true; $('aiSend').disabled = true;
    say('me', question);
    const at = fmt(now()), wait = thinking(action === 'explain' ? `Watching ${fmt(Math.max(0, now() - 180))} to ${at}…` : 'Thinking…');
    try {
      const { text } = await call(action, { question, history: chat.slice(-8), ...extra });
      wait.remove(); say('ai', text);
      chat.push({ who: 'me', text: question }, { who: 'ai', text });
    } catch (e) { wait.remove(); say('ai error', e.message); } finally { busy = false; $('aiSend').disabled = false; }
  }
  const labels = { short: 'Explain the last 3 minutes', simple: 'Explain the last 3 minutes simply', exam: 'Exam points of the last 3 minutes' };
  for (const b of $('aiChips').children) b.onclick = () => ask('explain', labels[b.dataset.explain] + ` (at ${fmt(now())})`, { style: b.dataset.explain });
  $('aiForm').onsubmit = (e) => {
    e.preventDefault();
    const q = $('aiInput').value.trim();
    if (!q || busy) return;
    $('aiInput').value = ''; grow();
    ask('ask', q);
  };
  const grow = () => { const t = $('aiInput'); t.style.height = 'auto'; t.style.height = Math.min(t.scrollHeight, 140) + 'px'; };
  $('aiInput').oninput = grow;
  $('aiInput').onkeydown = (e) => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); $('aiForm').requestSubmit(); } };

  /* Notes: a map of the whole lecture, made once per video for everyone */
  function loadNotes() {
    const id = videoId();
    if (!id || notesFor.has(id)) return drawMap();
    if (!length()) { setTimeout(loadNotes, 1500); return; } // the player does not know the length yet
    const p = call('notes').then((d) => { notesFor.set(id, d.notes); }, (e) => { notesFor.set(id, { error: e.message }); });
    notesFor.set(id, p);
    drawMap();
    p.then(drawMap);
  }
  let shownFor = '', shownAt = -1;
  function drawMap() {
    const id = videoId(), n = notesFor.get(id), map = $('aiMap');
    const current = n?.sections ? n.sections.findLastIndex((s) => s.start <= now()) : -1;
    if (shownFor === id + (n?.sections ? 'ready' : n?.error || 'wait') && shownAt === current) return;
    shownFor = id + (n?.sections ? 'ready' : n?.error || 'wait'); shownAt = current;
    $('aiMapNote').textContent = !id ? NO_VIDEO : !n || n instanceof Promise ? 'Reading the lecture. The first time takes up to a minute…' : n.error || '';
    $('aiMapNote').classList.toggle('bad', !!n?.error);
    map.replaceChildren();
    for (const [i, s] of (n?.sections || []).entries()) {
      const li = el('li', i === current ? 'now' : i < current ? 'seen' : '');
      const b = el('button', 'ts big'); b.dataset.t = s.start; b.title = 'Jump here for everyone';
      b.append(el('time', '', fmt(s.start)), el('b', '', s.topic));
      const ul = el('ul'); for (const p of s.points) { const x = el('li'); x.innerHTML = inline(p); ul.append(x); }
      li.append(b, ul); map.append(li);
    }
    map.querySelector('.now')?.scrollIntoView?.({ block: 'nearest' });
  }
  for (const b of $('aiStyle').children) b.onclick = () => { style = b.dataset.style; for (const c of $('aiStyle').children) c.setAttribute('aria-checked', c === b); };
  $('aiSummary').onclick = async () => {
    const out = $('aiSummaryOut'), b = $('aiSummary');
    if (b.disabled) return;
    b.disabled = true; out.replaceChildren(el('p', 'aiQuiet', `Summing up 0:00 to ${fmt(now())}…`));
    try { await notesReady(); const { text } = await call('summary', { style }); out.replaceChildren(md(text)); }
    catch (e) { out.replaceChildren(el('p', 'bad', e.message)); } finally { b.disabled = false; }
  };
  async function notesReady() {
    loadNotes();
    const n = notesFor.get(videoId());
    if (n instanceof Promise) await n;
    const done = notesFor.get(videoId());
    if (!done?.sections) throw new Error(done?.error || 'The notes for this lecture are not ready yet.');
  }

  /* Practice: a quiz, and coding exercises that open in VS Code */
  const out = $('aiPracticeOut');
  async function practice(button, wait, work) {
    if (button.disabled) return;
    for (const b of [$('aiQuiz'), $('aiExercise')]) b.disabled = true;
    out.replaceChildren(el('p', 'aiQuiet', wait));
    try { await notesReady(); await work(); } catch (e) { out.replaceChildren(el('p', 'bad', e.message)); }
    finally { for (const b of [$('aiQuiz'), $('aiExercise')]) b.disabled = false; }
  }
  $('aiQuiz').onclick = () => practice($('aiQuiz'), `Writing questions on 0:00 to ${fmt(now())}…`, async () => {
    const { questions } = await call('quiz');
    let right = 0, answered = 0;
    const score = el('p', 'score');
    out.replaceChildren(...questions.map((q, n) => {
      const card = el('div', 'quiz'), h = el('p', 'q'); h.innerHTML = `<span>${n + 1}.</span> ` + inline(q.question);
      card.append(h);
      if (q.code) { const pre = el('pre'); pre.append(el('code', '', q.code)); card.append(pre); }
      const opts = el('div', 'opts');
      q.options.forEach((o, i) => {
        const b = el('button'); b.innerHTML = inline(o);
        b.onclick = () => {
          for (const x of opts.children) x.disabled = true;
          opts.children[q.answer].classList.add('right');
          if (i !== q.answer) b.classList.add('wrong'); else right++;
          const why = el('div', 'why'); why.innerHTML = (i === q.answer ? '<b>Right.</b> ' : '<b>Not quite.</b> ') + inline(q.why) + (q.at ? ` <button class="ts" data-t="${Math.floor(q.at)}" title="Jump here for everyone">Watch it at ${fmt(q.at)}</button>` : '');
          card.append(why);
          if (++answered === questions.length) score.textContent = `You got ${right} of ${questions.length}.` + (right === questions.length ? ' Great work!' : ' Watch the parts you missed, then try again.');
        };
        opts.append(b);
      });
      card.append(opts);
      return card;
    }), score);
  });

  const inBrowserCode = () => codeFrom === 'browser' && !!codeWin()?.putFile;
  $('aiExercise').onclick = () => practice($('aiExercise'), `Making an exercise on what you just watched…`, async () => {
    const { exercise: ex } = await call('exercise', { python: codeFrom !== 'laptop' });
    exercise = ex;
    const card = el('div', 'exercise');
    card.append(el('h4', '', ex.title), md(ex.task));
    if (inBrowserCode()) {
      ex.file = await codeWin().putFile(ex.file, ex.starter);
      const n = el('p', 'aiQuiet'); n.innerHTML = `Opened <code>${esc(ex.file)}</code> in VS Code. Write your answer there, run it, then press Check.`;
      card.append(n);
    } else {
      card.append(el('p', 'aiQuiet', codeFrom === 'laptop' ? 'Copy this into a new file in your VS Code. When you are done, paste your code below.' : 'Starting code:'));
      card.append(md('```\n' + ex.starter + '```'));
      const box = el('textarea'); box.id = 'aiCode'; box.rows = 6; box.placeholder = 'Paste your code here to check it'; box.spellcheck = false;
      card.append(box);
    }
    const row = el('div', 'aiRow'), check = el('button', 'main', 'Check my answer'), harder = el('button', '', 'Another one'), sol = el('button', '', 'Show the solution');
    const result = el('div', 'result');
    check.onclick = async () => {
      if (check.disabled) return;
      check.disabled = true; result.replaceChildren(el('p', 'aiQuiet', 'Reading your code…'));
      try {
        const code = inBrowserCode() ? await codeWin().getFile(ex.file) : $('aiCode')?.value;
        if (code == null) throw new Error(`I cannot find ${ex.file} in VS Code any more. Was it renamed?`);
        const { check: c } = await call('check', { exercise: ex, code });
        const badge = el('b', 'verdict ' + c.verdict, { correct: 'Correct', almost: 'Almost there', not_yet: 'Not yet' }[c.verdict] || 'Checked');
        result.replaceChildren(badge, md(c.feedback));
        if (c.hint) { const h = el('p', 'hint'); h.innerHTML = '<b>Hint:</b> ' + inline(c.hint); result.append(h); }
      } catch (e) { result.replaceChildren(el('p', 'bad', e.message)); } finally { check.disabled = false; }
    };
    harder.onclick = () => $('aiExercise').click();
    sol.onclick = () => { show('ask'); ask('ask', `Show me the solution to the exercise "${ex.title}", explained step by step.`, { history: [...chat.slice(-6), { who: 'ai', text: 'Exercise: ' + ex.task + '\n```\n' + ex.starter + '```' }] }); };
    row.append(check, harder, sol);
    card.append(row, result);
    out.replaceChildren(card);
  });

  /* Keep up with the video */
  let lastVideo = '';
  setInterval(() => {
    if (ai.hidden || !state) return;
    if (videoId() !== lastVideo) { lastVideo = videoId(); $('aiSummaryOut').replaceChildren(); loadNotes(); }
    $('aiWhere').textContent = 'You are at ' + fmt(now()) + (notesFor.get(videoId())?.title ? ' · ' + notesFor.get(videoId()).title : '');
    if (tab === 'notes') drawMap();
  }, 1000);
  addEventListener('resize', () => { if (!ai.hidden) showMode(); });
})();
