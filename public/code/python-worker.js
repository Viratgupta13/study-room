// Runs one Python file, away from the page so a loop that never ends cannot freeze the room.
import cdn from './cdn.js';
const VERSION = '314.0.8', LOCAL = '/python/' + VERSION + '/', ROOT = '/code';
const ownFetch = self.fetch.bind(self);
self.fetch = (what, options) => {
  const url = new URL(what?.url || what, location.href), near = url.origin === location.origin && cdn[url.pathname];
  return near ? ownFetch(near.url, { integrity: near.integrity }).then((r) => { if (!r.ok) throw new Error(r.status); return r; }).catch(() => ownFetch(what, options)) : ownFetch(what, options);
};
const ready = (async () => {
  const { loadPyodide } = await import(LOCAL + 'pyodide.mjs');
  // Packages such as numpy are only fetched when a program imports them.
  return loadPyodide({ indexURL: LOCAL, packageBaseUrl: `https://cdn.jsdelivr.net/pyodide/v${VERSION}/full/` });
})();
ready.catch(() => {});

const lines = []; let waiting = null;
const readLine = () => (lines.length ? Promise.resolve(lines.shift()) : new Promise((r) => { waiting = r; postMessage({ type: 'asking' }); }));

// Output goes out at once, unless a program prints so much that it would choke the page.
const decoder = new TextDecoder(); let held = '', sent = 0, since = 0;
function write(bytes) {
  held += decoder.decode(bytes, { stream: true });
  const now = performance.now();
  if (now - since > 50) { since = now; sent = 0; }
  if (sent++ < 100 || held.length > 1e5) flush();
  return bytes.length;
}
function flush() { if (held) { postMessage({ type: 'text', text: held }); held = ''; } }

const base64 = (bytes) => { let s = ''; for (let i = 0; i < bytes.length; i += 32768) s += String.fromCharCode(...bytes.subarray(i, i + 32768)); return btoa(s); };
const bytes = (text) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));

const RUNNER = `
import sys, os, builtins, types, traceback
from pyodide.ffi import run_sync, can_run_sync

def _line():
    if not can_run_sync():
        raise RuntimeError("input() needs the latest Chrome or Edge")
    sys.stdout.flush()
    return run_sync(_read_line())

def _input(prompt="", /):
    sys.stdout.write(str(prompt))
    line = _line()
    if line is None:
        raise EOFError("EOF when reading a line")
    return line

class _Stdin:
    encoding = "utf-8"
    def readline(self, size=-1):
        line = _line()
        return "" if line is None else line + "\\n"
    def __iter__(self):
        return iter(self.readline, "")
    def readlines(self, hint=-1):
        return list(self)
    def read(self, size=-1):
        return "".join(self)
    def isatty(self):
        return True
    def flush(self):
        pass

def _run(path):
    builtins.input = _input
    sys.stdin = _Stdin()
    sys.argv = [path]
    sys.path.insert(0, os.path.dirname(path))
    main = types.ModuleType("__main__")
    main.__file__ = path
    sys.modules["__main__"] = main
    code = 0
    try:
        with open(path, "rb") as f:
            source = f.read()
        exec(compile(source, path, "exec"), main.__dict__)
    except SystemExit as e:
        if isinstance(e.code, str):
            print(e.code, file=sys.stderr)
        code = e.code if isinstance(e.code, int) else 1 if e.code else 0
    except BaseException as e:
        code = 1
        traceback.print_exception(e.with_traceback(e.__traceback__ and e.__traceback__.tb_next))
    sys.stdout.flush()
    sys.stderr.flush()
    return code
_run
`;

async function run({ files, main }) {
  const py = await ready, FS = py.FS, before = new Map();
  for (const f of files) {
    const path = ROOT + '/' + f.path;
    FS.mkdirTree(path.slice(0, path.lastIndexOf('/')));
    FS.writeFile(path, bytes(f.data));
    before.set(f.path, f.data);
  }
  FS.chdir((ROOT + '/' + main).replace(/\/[^/]*$/, ''));
  py.setStdout({ write, isatty: true }); py.setStderr({ write, isatty: true });
  const source = files.filter((f) => f.path.endsWith('.py')).map((f) => new TextDecoder().decode(bytes(f.data)));
  for (const s of source) {
    // A file with a mistake in it cannot be searched for imports; running it shows the mistake.
    try { await py.loadPackagesFromImports(s, { messageCallback: (m) => /^Loading/.test(m) && postMessage({ type: 'text', text: m + '\n' }), errorCallback: (m) => postMessage({ type: 'text', text: m + '\n' }) }); } catch {}
  }
  py.globals.set('_read_line', readLine);
  const start = py.runPython(RUNNER);
  const code = await start.callPromising(ROOT + '/' + main);
  // Files the program wrote go back to the person's folder.
  const changed = [];
  const look = (dir) => {
    for (const name of FS.readdir(ROOT + dir)) {
      if (name === '.' || name === '..' || name === '__pycache__') continue;
      const path = dir + '/' + name;
      if (FS.isDir(FS.stat(ROOT + path).mode)) { look(path); continue; }
      const data = base64(FS.readFile(ROOT + path));
      if (before.get(path.slice(1)) !== data) changed.push({ path: path.slice(1), data });
    }
  };
  look('');
  return { code, files: changed };
}
onmessage = async ({ data }) => {
  if (data.type === 'line') { if (waiting) { const w = waiting; waiting = null; w(data.line); } else lines.push(data.line); return; }
  try { const r = await run(data); flush(); postMessage({ type: 'done', ...r }); } catch (e) {
    flush(); postMessage({ type: 'text', text: 'Python could not run this: ' + e.message + '\n' }); postMessage({ type: 'done', code: 1, files: [] });
  }
};
