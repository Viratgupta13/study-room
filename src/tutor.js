// The AI tutor. It answers from the lecture itself: Google Gemini watches the YouTube video.
// The page sends where the person is in the video, so "this part" means the last few minutes they saw.
// One Tutor object per video keeps that video's notes, so a lecture is read only once for everyone.
// Other Tutor objects count questions per person and for the whole site, so the free quota cannot be used up by one visitor.
import { DurableObject } from 'cloudflare:workers';

const API = 'https://generativelanguage.googleapis.com/v1beta/interactions';
const MODEL = 'gemini-3.8-flash'; // free, and the quickest Flash when tested in December 2026
const BACKUP = 'gemini-3.5-flash-lite'; // used when the main one is overloaded
const PER_DAY = 40; // questions per person (by internet address) per day
const SITE_PER_DAY = 1200; // for everyone together, below what the free plan allows
const NOTES_PER_DAY = 25; // new lectures read per day; each one uses up to an hour of the free video quota
const LONGEST = 6 * 3600; // longer videos get no notes, only answers about the last minutes
const VIDEO_PER_DAY = 7 * 3600; // the free plan lets Gemini watch 8 hours of YouTube a day; past this, answers use the notes only
const RECENT = 180; // seconds of video that "this part" means
const MAX_TEXT = 4000, MAX_CODE = 20000, MAX_TURNS = 8;

const SYSTEM = `You are a friendly tutor sitting next to a student who is watching a YouTube lecture.
Answer from the lecture first. Say so when something was not in the lecture, then answer from your own knowledge.
Be short and clear: simple English, short paragraphs or bullet points, no long introductions.
Use Markdown: **bold**, bullet lists, ### headings and fenced code blocks with the language name. No tables, no horizontal lines, and no LaTeX: write maths as plain text like 5 - 0 = 5.
When you refer to a moment of the video, write the time in square brackets, like [12:05].
Never give the full solution to an exercise unless the student asks for it.`;

const STYLES = {
  short: 'Keep it short and crisp: the key points only.',
  exam: 'Write it from an exam point of view: definitions, key points to remember, common mistakes, and the kind of questions that are asked.',
  simple: 'Explain it very simply, as to a beginner, with one everyday example.',
};

const time = (s) => { s = Math.max(0, Math.floor(s)); const h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60; return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(s % 60).padStart(2, '0'); };
const text = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const youtube = (id) => 'https://www.youtube.com/watch?v=' + id;
class Refused extends Error { constructor(status, message) { super(message); this.status = status; } }

/* Gemini */
async function gemini(env, { input, schema, system = SYSTEM, thinking = 'low', wait = 25000 }) {
  if (env.AI_FAKE) return fake(input, schema);
  if (!env.GEMINI_API_KEY) throw new Refused(503, 'The AI tutor is not set up on this site yet.');
  const ask = (model) => {
    const body = { model, input, system_instruction: system, store: false, generation_config: { thinking_level: thinking } };
    if (schema) body.response_format = { type: 'text', mime_type: 'application/json', schema };
    // A model that hangs counts as busy, so the backup gets its turn instead of the student waiting for minutes.
    return fetch(API, { method: 'POST', headers: { 'content-type': 'application/json', 'x-goog-api-key': env.GEMINI_API_KEY }, body: JSON.stringify(body), signal: AbortSignal.timeout(model === BACKUP ? wait * 2 : wait) })
      .catch((e) => { if (e.name !== 'TimeoutError' && e.name !== 'AbortError') throw e; return new Response(JSON.stringify({ error: { message: model + ' took too long' } }), { status: 504 }); });
  };
  let r = await ask(env.AI_MODEL || MODEL);
  // Google's free models are sometimes overloaded for a while; the lighter model is usually free then.
  if ([429, 500, 503, 504].includes(r.status)) { console.log('Gemini', r.status, 'trying', BACKUP); r = await ask(BACKUP); }
  const data = await r.json().catch(() => ({}));
  if (!r.ok) {
    const why = data.error?.message || r.statusText;
    console.log('Gemini', r.status, why);
    if ([429, 500, 503, 504].includes(r.status)) throw new Refused(429, 'The AI is very busy right now. Try again in a minute.');
    throw new Refused(r.status === 400 ? 400 : 502, 'The AI could not answer: ' + why);
  }
  const out = (data.steps || []).filter((s) => s.type === 'model_output').flatMap((s) => s.content || []).map((c) => c.text || '').join('')
    || data.output_text || '';
  if (!out) throw new Refused(502, 'The AI gave an empty answer. Try again.');
  if (!schema) return out;
  try { return JSON.parse(out.replace(/^```(?:json)?\s*|\s*```$/g, '')); } catch { throw new Refused(502, 'The AI answer was cut off. Try again.'); }
}
const tutor = (env, name) => env.TUTOR.get(env.TUTOR.idFromName(name));
// Seconds of video Gemini may still watch today, for the whole site.
const watch = async (env, seconds) => (await tutor(env, 'site-video').spend(VIDEO_PER_DAY, Math.ceil(seconds))) >= 0;
const words = (t) => ({ type: 'text', text: t });
// The video part. "from"/"to" pick a part of the lecture, so a question about the last minutes does not send the whole hour.
const video = (id, from, to) => {
  const v = { type: 'video', uri: youtube(id), processing: { type: 'static', fps: 0.5 } };
  if (from != null) Object.assign(v.processing, { start_offset: Math.floor(from) + 's', end_offset: Math.ceil(to) + 's' });
  return v;
};
// Asking about only a part of a YouTube video is new in Gemini. If it is refused, the question goes with the notes only.
async function withClip(env, id, from, to, rest, notes) {
  if (notes && !await watch(env, to - from)) return gemini(env, rest);
  try { return await gemini(env, { ...rest, input: [video(id, from, to), ...rest.input] }); } catch (e) {
    if (!(e instanceof Refused) || e.status !== 400 || !notes) throw e;
    return gemini(env, rest);
  }
}

const NOTES = {
  type: 'object',
  properties: {
    title: { type: 'string' }, language: { type: 'string', description: 'The programming language taught, or "none"' },
    sections: { type: 'array', items: { type: 'object', properties: {
      start: { type: 'integer', description: 'seconds from the start' }, topic: { type: 'string' },
      points: { type: 'array', items: { type: 'string' } },
    }, required: ['start', 'topic', 'points'] } },
  },
  required: ['title', 'language', 'sections'],
};
const QUIZ = {
  type: 'object',
  properties: { questions: { type: 'array', items: { type: 'object', properties: {
    question: { type: 'string' }, code: { type: 'string', description: 'a short code snippet the question is about, or empty' },
    options: { type: 'array', items: { type: 'string' } }, answer: { type: 'integer', description: 'index of the right option' },
    why: { type: 'string' }, at: { type: 'integer', description: 'second of the video where this is taught' },
  }, required: ['question', 'code', 'options', 'answer', 'why', 'at'] } } },
  required: ['questions'],
};
const EXERCISE = {
  type: 'object',
  properties: {
    title: { type: 'string' }, language: { type: 'string' }, file: { type: 'string', description: 'file name like vowels_count.py' },
    task: { type: 'string', description: 'what to do, in 2 to 5 short sentences, with an example input and output' },
    starter: { type: 'string', description: 'starting code: the task as comments at the top, then a function or main to fill in, never the solution' },
  },
  required: ['title', 'language', 'file', 'task', 'starter'],
};
const CHECK = {
  type: 'object',
  properties: {
    verdict: { type: 'string', enum: ['correct', 'almost', 'not_yet'] },
    feedback: { type: 'string', description: 'Markdown. What is right, what is wrong and why, with the line it is on. Short.' },
    hint: { type: 'string', description: 'one hint for the next step, without the solution, or empty if correct' },
  },
  required: ['verdict', 'feedback', 'hint'],
};

const notesText = (notes, upTo = Infinity) => !notes ? '' : `Notes on the lecture "${notes.title}" (${notes.language}):\n` + notes.sections
  .filter((s) => s.start <= upTo).map((s) => `[${time(s.start)}] ${s.topic}: ${s.points.join(' ')}`).join('\n');

/* What the page asks for */
async function answer(env, ask, notes) {
  const { video: id, at, length } = ask;
  const from = Math.max(0, at - RECENT), to = Math.max(at, Math.min(length || Infinity, from + RECENT) || at + 1);
  const where = `The student is at [${time(at)}] of the video.`;
  const style = STYLES[ask.style] || STYLES.short;
  switch (ask.action) {
    case 'explain':
      return { text: await withClip(env, id, from, to, { input: [words(`${notesText(notes, at)}\n\n${where} The video part above is [${time(from)}] to [${time(to)}].\nExplain what was taught in this part. ${style}`)] }, notes) };
    case 'summary':
      if (!notes) throw new Refused(400, 'The notes for this lecture are not ready yet.');
      return { text: await gemini(env, { input: [words(`${notesText(notes, at)}\n\n${where}\nWrite a summary of everything taught so far. ${style}`)] }) };
    case 'ask': {
      const turns = (Array.isArray(ask.history) ? ask.history : []).slice(-MAX_TURNS).map((t) => ({
        type: t.who === 'ai' ? 'model_output' : 'user_input', content: [words(text(t.text, MAX_TEXT) || '.')],
      }));
      const question = text(ask.question, MAX_TEXT);
      if (!question) throw new Refused(400, 'Write a question first.');
      const first = `${notesText(notes)}\n\n${where} The video part attached is [${time(from)}] to [${time(to)}], what they just watched.`;
      // The video goes with the newest question, so earlier turns stay text only.
      const rest = { input: [...turns, { type: 'user_input', content: [words(first + '\n\nQuestion: ' + question)] }] };
      if (notes && !await watch(env, to - from)) return { text: await gemini(env, rest) };
      try {
        return { text: await gemini(env, { input: [...turns, { type: 'user_input', content: [video(id, from, to), words(first + '\n\nQuestion: ' + question)] }] }) };
      } catch (e) { if (!(e instanceof Refused) || e.status !== 400 || !notes) throw e; return { text: await gemini(env, rest) }; }
    }
    case 'quiz': {
      if (!notes) throw new Refused(400, 'The notes for this lecture are not ready yet.');
      const out = await gemini(env, { schema: QUIZ, thinking: 'low', input: [words(`${notesText(notes, at)}\n\n${where}\nWrite 5 multiple choice questions with 4 options each, only about what was taught up to [${time(at)}]. Mix easy and harder ones, from an exam point of view. Prefer questions like "what does this code print" when the lecture is about code.`)] });
      return { questions: (out.questions || []).filter((q) => Array.isArray(q.options) && q.options[q.answer] != null).slice(0, 5) };
    }
    case 'exercise': {
      if (!notes) throw new Refused(400, 'The notes for this lecture are not ready yet.');
      const lang = ask.python ? 'Python (the editor here can only run Python)' : 'the language taught in the lecture, or Python if none';
      const out = await gemini(env, { schema: EXERCISE, thinking: 'low', input: [words(`${notesText(notes, at)}\n\n${where}\nMake one small coding exercise in ${lang} that practises what was taught most recently, up to [${time(at)}]. It should take 5 to 15 minutes. Use only what the lecture has taught so far and basic Python, nothing it has not covered yet. End the starting code with a line that calls the function on the example, so running it shows the result. ${ask.harder ? 'Make it harder than usual.' : ''}`)] });
      const file = (String(out.file || '').toLowerCase().replace(/[^\w.-]+/g, '_').replace(/^[._]+/, '') || 'exercise.py').slice(0, 60);
      return { exercise: { ...out, file } };
    }
    case 'check': {
      const ex = ask.exercise || {}, code = text(ask.code, MAX_CODE);
      if (!code) throw new Refused(400, 'There is no code to check yet.');
      const out = await gemini(env, { schema: CHECK, thinking: 'low', input: [words(`Exercise "${text(ex.title, 200)}" (${text(ex.language, 40)}):\n${text(ex.task, MAX_TEXT)}\n\nThe student's code:\n\`\`\`\n${code}\n\`\`\`\n\nCheck it carefully. Run it in your head on the example and on edge cases. "correct" only if it fully works.`)] });
      return { check: out };
    }
  }
  throw new Refused(400, 'Unknown request.');
}

export async function handleAi(request, env) {
  if (request.method !== 'POST') return Response.json({ error: 'POST only' }, { status: 405 });
  const origin = request.headers.get('origin'), url = new URL(request.url);
  if (!origin || !URL.canParse(origin) || new URL(origin).host !== url.host) return Response.json({ error: 'Wrong origin' }, { status: 403 });
  let ask;
  try { ask = await request.json(); } catch { return Response.json({ error: 'Bad request' }, { status: 400 }); }
  if (!ask || !/^[\w-]{11}$/.test(ask.video || '') || !Number.isFinite(ask.at)) return Response.json({ error: 'Bad request' }, { status: 400 });
  ask.at = Math.max(0, Math.min(ask.at, 360000)); ask.length = Number.isFinite(ask.length) ? ask.length : 0;
  const ip = request.headers.get('cf-connecting-ip') || 'local';
  const { success } = await env.AI_BURST.limit({ key: ip });
  if (!success) return Response.json({ error: 'Slow down a little: a few questions per minute.' }, { status: 429 });
  const tutor = (name) => env.TUTOR.get(env.TUTOR.idFromName(name));
  try {
    // Errors cannot cross into a Tutor object and back with their status, so they come back as answers.
    const refused = (r) => { if (r?.error) throw new Refused(r.status, r.error); return r; };
    if (ask.action !== 'notes') {
      const left = await tutor('ip:' + ip).spend(PER_DAY);
      if (left < 0) throw new Refused(429, `That was today's ${PER_DAY} questions. The tutor is back tomorrow.`);
      if (await tutor('site').spend(SITE_PER_DAY) < 0) throw new Refused(429, 'The tutor has answered all it can for today. Back tomorrow.');
      const notes = await tutor('video:' + ask.video).saved();
      const out = await answer(env, ask, notes);
      return Response.json({ ...out, left });
    }
    const notes = refused(await tutor('video:' + ask.video).notes(ask.video, ask.length, ip));
    return Response.json({ notes });
  } catch (e) {
    if (e instanceof Refused) return Response.json({ error: e.message }, { status: e.status });
    console.log(e.stack || e);
    return Response.json({ error: 'Something went wrong. Try again.' }, { status: 500 });
  }
}

export class Tutor extends DurableObject {
  making = null;

  // Counts uses for today. Answers how many are left, below zero when there are not enough.
  async spend(limit, amount = 1) {
    const day = new Date().toISOString().slice(0, 10), used = (await this.ctx.storage.get(day)) || 0;
    if (used + amount > limit) return -1;
    if (used === 0) { await this.ctx.storage.deleteAll(); await this.ctx.storage.setAlarm(Date.now() + 3 * 86400000); }
    await this.ctx.storage.put(day, used + amount);
    return limit - used - amount;
  }
  async alarm() { await this.ctx.storage.deleteAll(); }

  saved() { return this.ctx.storage.get('notes'); }
  // A lecture is read once. Everyone who opens it meanwhile waits for the same reading.
  async notes(id, length, ip) {
    const done = await this.saved();
    if (done) return done;
    if (length > LONGEST) return { status: 400, error: 'This video is longer than 6 hours, so there are no notes. You can still ask about the part you are watching.' };
    try { return await (this.making ||= this.make(id, length, ip).finally(() => { this.making = null; })); }
    catch (e) { if (e instanceof Refused) return { status: e.status, error: e.message }; throw e; }
  }
  async make(id, length, ip) {
    const env = this.env, tutor = (name) => env.TUTOR.get(env.TUTOR.idFromName(name));
    if (await tutor('notes:' + ip).spend(5) < 0) throw new Refused(429, 'You have opened many new lectures today. Notes for this one come tomorrow; questions still work.');
    if (await tutor('site-notes').spend(NOTES_PER_DAY) < 0 || !await watch(env, length || 3600)) throw new Refused(429, 'The tutor has read all the new lectures it can for today. Notes for this one come tomorrow; questions still work.');
    const notes = await gemini(env, { schema: NOTES, thinking: 'low', wait: 150000, input: [
      { type: 'video', uri: youtube(id), processing: { type: 'static', fps: length > 2 * 3600 ? 0.05 : 0.2 } }, // what is said matters most; few frames keep long lectures small
      words('Make study notes of this whole lecture, in order. One section for every topic, about every 3 to 8 minutes, each with the second it starts and 2 to 5 short points that a student must remember, with exact names, syntax and examples from the video.'),
    ] });
    notes.sections = (notes.sections || []).filter((s) => Number.isFinite(s.start) && s.topic).sort((a, b) => a.start - b.start).slice(0, 80);
    if (!notes.sections.length) throw new Refused(502, 'The AI could not read this lecture. Questions about the part you watch may still work.');
    await this.ctx.storage.put('notes', notes);
    return notes;
  }
}

/* Answers for tests, so they run without a key and without using the quota. */
function fake(input, schema) {
  const said = JSON.stringify(input);
  if (!schema) return `**Fake answer.** You asked: ${said.length} characters. See [1:05]. \n\n\`\`\`python\nprint("hi")\n\`\`\``;
  if (schema === NOTES) return { title: 'Fake lecture', language: 'python', sections: [{ start: 0, topic: 'Start', points: ['Hello'] }, { start: 65, topic: 'Strings', points: ['Slicing like s[1:3]'] }] };
  if (schema === QUIZ) return { questions: [{ question: 'What does this print?', code: 'print("ab"[1])', options: ['a', 'b', 'ab', 'Error'], answer: 1, why: 'Index 1 is the second letter.', at: 65 }] };
  if (schema === EXERCISE) return { title: 'Count vowels', language: 'python', file: 'count_vowels.py', task: 'Write `count_vowels(s)`. Example: `count_vowels("study")` gives 1.', starter: '# Count the vowels in a word\n\ndef count_vowels(s):\n    pass\n\nprint(count_vowels("study"))\n' };
  if (schema === CHECK) return said.includes('for ') ? { verdict: 'correct', feedback: 'Works for every case.', hint: '' } : { verdict: 'not_yet', feedback: 'It returns `None` on line 4.', hint: 'Loop over the letters.' };
}
