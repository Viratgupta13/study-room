// VS Code inside the room page. Files are either saved in this browser or in a folder on the person's own laptop.
import { runPython, typeLine, stopPython } from './python.js';
import cdn from './cdn.js';

const VERSION = '1.91.1', BASE = location.origin + '/vscode/' + VERSION;
const SAVED = '/my-code'; // the folder that lives in this browser
const $ = (id) => document.getElementById(id);
const remember = (path) => { try { localStorage.setItem('codeFolder', path); } catch {} };
const remembered = () => { try { return localStorage.getItem('codeFolder') || SAVED; } catch { return SAVED; } };

// Browsers without folder access also lack these two, which VS Code looks for.
if (window.FileSystemHandle) for (const f of ['queryPermission', 'requestPermission']) FileSystemHandle.prototype[f] ??= async () => 'granted';

/* VS Code finds folders by path in this database, so a folder stored here can be opened like any other. */
const STORES = ['vscode-userdata-store', 'vscode-logs-store', 'vscode-filehandles-store'];
const database = () => new Promise((yes, no) => {
  const r = indexedDB.open('vscode-web-db');
  r.onupgradeneeded = () => { for (const s of STORES) if (!r.result.objectStoreNames.contains(s)) r.result.createObjectStore(s); };
  r.onsuccess = () => yes(r.result); r.onerror = () => no(r.error);
});
async function handles(mode, act) {
  const db = await database();
  try {
    return await new Promise((yes, no) => {
      const r = act(db.transaction(STORES[2], mode).objectStore(STORES[2]));
      r.onsuccess = () => yes(r.result); r.onerror = () => no(r.error);
    });
  } finally { db.close(); }
}

const FIRST_FILE = `# Your code is saved in this browser as you type.
# Press the play button at the top right, or F5, to run it.

name = input("What is your name? ")
print("Hello,", name)
`;
async function savedFolder() {
  const root = await navigator.storage.getDirectory();
  let dir;
  try { dir = await root.getDirectoryHandle('my-code'); } catch {
    dir = await root.getDirectoryHandle('my-code', { create: true });
    const out = await (await dir.getFileHandle('main.py', { create: true })).createWritable();
    await out.write(FIRST_FILE); await out.close();
  }
  await handles('readwrite', (s) => s.put(dir, SAVED));
  navigator.storage.persist?.().catch(() => {});
}

/* Used by the room page around this one. */
window.laptopFolder = () => (remembered() === SAVED ? '' : remembered().slice(1));
window.canOpenFolder = () => typeof showDirectoryPicker === 'function';
window.openFolder = async () => {
  let dir;
  try { dir = await showDirectoryPicker({ id: 'code', mode: 'readwrite' }); } catch (e) { if (e.name === 'AbortError') return; throw e; }
  let path = '/' + dir.name;
  for (let n = 2; path === SAVED || await taken(path, dir); n++) path = `/${dir.name}-${n}`;
  await handles('readwrite', (s) => s.put(dir, path));
  go(path);
};
async function taken(path, dir) { const h = await handles('readonly', (s) => s.get(path)); return !!h && !(await h.isSameEntry(dir)); }
window.closeFolder = () => go(SAVED);
function go(path) { remember(path); location.reload(); }

/* Browsers ask again for a laptop folder after the tab was closed, and only after a click. */
async function chooseFolder() {
  const path = remembered();
  if (path === SAVED) return SAVED;
  const dir = await handles('readonly', (s) => s.get(path));
  if (!dir) { remember(SAVED); return SAVED; }
  if (await dir.queryPermission({ mode: 'readwrite' }) === 'granted') return path;
  $('startText').textContent = `You were working in the folder "${dir.name}" on your laptop.`;
  return new Promise((done) => {
    const button = (text, act) => { const b = document.createElement('button'); b.textContent = text; b.onclick = act; $('startButtons').append(b); };
    button('Open it again', async () => { if (await dir.requestPermission({ mode: 'readwrite' }) === 'granted') done(path); });
    button('Use files saved in this browser', () => { remember(SAVED); done(SAVED); });
  }).finally(() => { $('startButtons').replaceChildren(); $('startText').textContent = 'Opening VS Code…'; });
}

function loadVSCode() {
  for (const k of Object.keys(webPackagePaths)) webPackagePaths[k] = `${BASE}/modules/${k}/${webPackagePaths[k]}`;
  require.config({ baseUrl: BASE + '/out', recordStats: false, paths: webPackagePaths, trustedTypesPolicy: window.trustedTypes?.createPolicy('amdLoader', { createScriptURL: (v) => v }) });
  const script = (src, integrity) => new Promise((yes, no) => { const s = document.createElement('script'); if (integrity) { s.integrity = integrity; s.crossOrigin = 'anonymous'; } s.src = src; s.onload = yes; s.onerror = () => no(new Error('VS Code did not load')); document.head.append(s); });
  const main = '/vscode/' + VERSION + '/out/vs/workbench/workbench.web.main.js';
  return script(BASE + '/out/vs/workbench/workbench.web.main.nls.js').then(() => script(cdn[main].url, cdn[main].integrity).catch(() => script(main)))
    .then(() => new Promise((yes, no) => require(['vs/workbench/workbench.web.main'], yes, no)));
}

try {
  await savedFolder();
  const folder = await chooseFolder();
  const vs = await loadVSCode();
  const uri = (path) => vs.URI.from({ scheme: 'file', path });
  const here = new URL(location.origin);
  vs.create(document.body, {
    productConfiguration: { nameShort: 'VS Code', nameLong: 'VS Code', applicationName: 'study-room-code', dataFolderName: '.study-room', version: VERSION, enableTelemetry: false, extensionEnabledApiProposals: {} },
    additionalBuiltinExtensions: [vs.URI.from({ scheme: here.protocol.slice(0, -1), authority: here.host, path: '/code/extension' })],
    workspaceProvider: {
      workspace: { folderUri: uri(folder) }, trusted: true,
      open: async (w) => { if (!w?.folderUri) return false; go(w.folderUri.path); return true; },
    },
    configurationDefaults: {
      'files.autoSave': 'afterDelay', 'files.autoSaveDelay': 500, 'workbench.startupEditor': 'none', 'telemetry.telemetryLevel': 'off',
      'workbench.colorTheme': 'Default Dark Modern', 'editor.fontSize': 14, 'editor.minimap.enabled': false, 'workbench.tips.enabled': false,
      'window.commandCenter': false, 'workbench.layoutControl.enabled': false, 'terminal.integrated.tabs.enabled': false, 'terminal.integrated.gpuAcceleration': 'off',
    },
    defaultLayout: { editors: folder === SAVED ? [{ uri: uri(SAVED + '/main.py') }] : [] },
    // The extension calls these; output goes back through its own command.
    commands: [
      { id: 'studyRoom.python.run', handler: (job) => runPython(job, (event) => vs.commands.executeCommand('studyRoom.python.event', event)) },
      { id: 'studyRoom.python.line', handler: (id, line) => typeLine(id, line) },
      { id: 'studyRoom.python.stop', handler: (id) => stopPython(id) },
    ],
  });
  window.vs = vs;
  /* The AI tutor in the room page puts exercises here and reads them back to check them. */
  const folderHandle = () => (folder === SAVED ? navigator.storage.getDirectory().then((r) => r.getDirectoryHandle('my-code')) : handles('readonly', (s) => s.get(folder)));
  const exists = (dir, name) => dir.getFileHandle(name).then(() => true, () => false);
  window.putFile = async (name, text) => {
    const dir = await folderHandle(), dot = name.lastIndexOf('.'), stem = dot > 0 ? name.slice(0, dot) : name, ext = dot > 0 ? name.slice(dot) : '';
    let file = name;
    for (let n = 2; await exists(dir, file); n++) file = `${stem}_${n}${ext}`; // never over someone's own file
    const out = await (await dir.getFileHandle(file, { create: true })).createWritable();
    await out.write(text); await out.close();
    await vs.commands.executeCommand('vscode.open', uri(folder + '/' + file));
    return file;
  };
  window.getFile = async (name) => {
    await vs.commands.executeCommand('workbench.action.files.saveAll').catch(() => {});
    await new Promise((r) => setTimeout(r, 200));
    const dir = await folderHandle();
    try { return await (await (await dir.getFileHandle(name)).getFile()).text(); } catch { return null; }
  };
  $('start').remove();
  window.codeReady = true;
  parent.postMessage('code-ready', location.origin);
  // VS Code remembers open files only after a few seconds. Someone who reloads sooner would come back to an empty editor.
  if (folder === SAVED) setTimeout(async () => {
    if (document.querySelector('.tab, .monaco-editor')) return;
    try { await (await (await navigator.storage.getDirectory()).getDirectoryHandle('my-code')).getFileHandle('main.py'); } catch { return; } // they deleted it
    vs.commands.executeCommand('vscode.open', uri(SAVED + '/main.py'));
  }, 1500);
} catch (e) {
  console.error(e);
  $('startText').textContent = 'VS Code could not open here (' + e.message + '). Try the latest Chrome or Edge, and not a private window.';
}
