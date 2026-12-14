// The play button and the terminal. Python itself runs in the page around VS Code, see ../python.js.
const vscode = require('vscode');
const { commands, window, workspace, Uri, FileType } = vscode;

const SKIP = new Set(['node_modules', '__pycache__', 'venv', 'env', 'site-packages', 'dist', 'build']);
const MAX_BYTES = 8 * 1024 * 1024, MAX_FILES = 500, MAX_DEPTH = 6;
let terminal = null, out = null, current = null, typed = '', count = 0;

const toBase64 = (b) => { let s = ''; for (let i = 0; i < b.length; i += 32768) s += String.fromCharCode(...b.subarray(i, i + 32768)); return btoa(s); };
const fromBase64 = (t) => Uint8Array.from(atob(t), (c) => c.charCodeAt(0));
const print = (text) => out?.fire(text.replace(/\r?\n/g, '\r\n'));
const setRunning = (id) => { current = id; commands.executeCommand('setContext', 'studyRoom.running', !!id); };

function showTerminal() {
  if (!terminal) {
    out = new vscode.EventEmitter();
    let opened;
    const ready = new Promise((r) => { opened = r; });
    terminal = window.createTerminal({ name: 'Python', iconPath: new vscode.ThemeIcon('play'), pty: {
      onDidWrite: out.event, open: () => opened(), handleInput: type,
      close: () => { stop(); terminal = null; out = null; },
    } });
    terminal.ready = ready;
  }
  terminal.show(false);
  return terminal.ready;
}
function type(data) {
  if (!current) return;
  for (const c of data.startsWith('\x1b') ? '' : data) {
    if (c === '\x03') { print('^C'); return stop(); }
    if (c === '\r' || c === '\n') { print('\n'); commands.executeCommand('studyRoom.python.line', current, typed); typed = ''; }
    else if (c === '\x04') { if (!typed) commands.executeCommand('studyRoom.python.line', current, null); }
    else if (c === '\x7f') { if (typed) { typed = [...typed].slice(0, -1).join(''); print('\b \b'); } }
    else if (c >= ' ' || c === '\t') { typed += c; print(c); }
  }
}
function stop() {
  if (!current) return;
  commands.executeCommand('studyRoom.python.stop', current);
  setRunning(null); typed = '';
  print('\n\x1b[2mStopped.\x1b[0m\n');
}

// Programs can import and open the other files in the folder, so those go along. Very large folders are cut short.
async function collect(folder, main, text) {
  const files = [{ path: main, data: toBase64(text) }];
  let total = text.length, full = false;
  const look = async (dir, depth) => {
    for (const [name, kind] of await workspace.fs.readDirectory(Uri.joinPath(folder, dir))) {
      if (full) return;
      if (name.startsWith('.') || SKIP.has(name)) continue;
      const path = dir ? dir + '/' + name : name;
      if (kind === FileType.Directory) { if (depth < MAX_DEPTH) await look(path, depth + 1); continue; }
      if (path === main) continue;
      const { size } = await workspace.fs.stat(Uri.joinPath(folder, path));
      if (files.length >= MAX_FILES) { full = true; return; }
      if (total + size > MAX_BYTES) { full = true; continue; }
      files.push({ path, data: toBase64(await workspace.fs.readFile(Uri.joinPath(folder, path))) }); total += size;
    }
  };
  if (folder) await look('', 0);
  return { files, full };
}

let folderOfRun = null;
async function run(uri) {
  const doc = uri?.scheme ? await workspace.openTextDocument(uri) : window.activeTextEditor?.document;
  if (!doc || doc.languageId !== 'python') return window.showInformationMessage('Open a Python file first.');
  if (current) stop();
  const id = 'run' + (++count); setRunning(id); typed = '';
  try {
    await workspace.saveAll(false);
    await showTerminal();
    folderOfRun = workspace.getWorkspaceFolder(doc.uri)?.uri || null;
    const main = folderOfRun ? doc.uri.path.slice(folderOfRun.path.length + 1) : 'untitled.py';
    print(`\x1b[2m> python ${main}\x1b[0m\n`);
    const { files, full } = await collect(folderOfRun, main, new TextEncoder().encode(doc.getText()));
    if (full) print('\x1b[33mThis folder is big, so your program can only see part of it.\x1b[0m\n');
    if (current !== id) return;
    await commands.executeCommand('studyRoom.python.run', { id, main, files });
  } catch (e) { print('Could not run: ' + e.message + '\n'); if (current === id) setRunning(null); }
}
async function onEvent(e) {
  if (e.id !== current) return;
  if (e.type === 'text') return print(e.text);
  if (e.type !== 'done') return;
  setRunning(null);
  for (const f of folderOfRun ? e.files : []) {
    try { await workspace.fs.writeFile(Uri.joinPath(folderOfRun, f.path), fromBase64(f.data)); } catch (err) { print('Could not save ' + f.path + ': ' + err.message + '\n'); }
  }
  print(`\x1b[2m${e.code ? 'Finished with an error.' : 'Finished.'}\x1b[0m\n\n`);
}

exports.activate = (context) => {
  context.subscriptions.push(
    commands.registerCommand('studyRoom.runFile', run),
    commands.registerCommand('studyRoom.stopFile', stop),
    commands.registerCommand('studyRoom.otherLanguage', () => window.showInformationMessage('The browser can only run Python. To run this file, press "Use my laptop\'s VS Code" above.')),
    commands.registerCommand('studyRoom.python.event', onEvent),
  );
};
