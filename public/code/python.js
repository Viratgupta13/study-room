// Each run gets a fresh Python, like running a file in a terminal. One is kept warm so the next run starts quickly.
const runs = new Map();
let warm = null;
const start = () => new Worker('/code/python-worker.js', { type: 'module' });

export function runPython(job, tell) {
  const worker = warm || start(); warm = null;
  const run = { worker, tell, text: '', timer: 0 };
  runs.set(job.id, run);
  const flush = () => { clearTimeout(run.timer); run.timer = 0; if (run.text) { tell({ id: job.id, type: 'text', text: run.text }); run.text = ''; } };
  worker.onmessage = ({ data }) => {
    if (!runs.has(job.id)) return;
    if (data.type === 'text') {
      run.text += data.text;
      if (run.text.length > 200000) run.text = '\n[some output skipped]\n' + run.text.slice(-50000); // a loop that prints forever
      run.timer ||= setTimeout(flush, 30);
      return;
    }
    flush();
    tell({ id: job.id, ...data });
    if (data.type === 'done') { runs.delete(job.id); worker.terminate(); warm ||= start(); }
  };
  worker.onerror = (e) => { if (!runs.delete(job.id)) return; flush(); worker.terminate(); tell({ id: job.id, type: 'text', text: '\nPython stopped: ' + (e.message || 'it did not load') + '\n' }); tell({ id: job.id, type: 'done', code: 1, files: [] }); };
  worker.postMessage({ type: 'run', ...job });
}
export function typeLine(id, line) { runs.get(id)?.worker.postMessage({ type: 'line', line }); }
export function stopPython(id) { const run = runs.get(id); if (!run) return; runs.delete(id); clearTimeout(run.timer); run.worker.terminate(); warm ||= start(); }
