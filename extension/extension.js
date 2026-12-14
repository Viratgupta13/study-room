const vscode = require('vscode');
const path = require('path');
const { Laptop } = require('./laptop.js');
const { commands, window, workspace } = vscode;

const LANGUAGES = ['python', 'java', 'c', 'cpp', 'csharp', 'javascript', 'typescript', 'go', 'ruby', 'php', 'shellscript'];
const inside = !!process.env.STUDY_ROOM_INSIDE; // this copy runs in the VS Code that the room shows
let laptop = null, starting = null, status = null;

exports.activate = (context) => {
  commands.executeCommand('setContext', 'studyRoom.languages', LANGUAGES);
  commands.executeCommand('setContext', 'studyRoom.inside', inside);
  context.subscriptions.push(commands.registerCommand('studyRoom.run', run));
  if (inside) return;
  context.subscriptions.push(
    commands.registerCommand('studyRoom.connect', () => connect(context)),
    commands.registerCommand('studyRoom.disconnect', disconnect),
    window.registerUriHandler({ handleUri: (uri) => { if (uri.path === '/connect') connect(context); } }),
  );
};
exports.deactivate = () => laptop?.stop();

async function run(uri) {
  const doc = uri?.scheme ? await workspace.openTextDocument(uri) : window.activeTextEditor?.document;
  if (!doc || !LANGUAGES.includes(doc.languageId)) return window.showInformationMessage('Open a code file first.');
  if (doc.isUntitled && !await doc.save()) return;
  await workspace.saveAll(false);
  const file = doc.uri.fsPath, folder = workspace.getWorkspaceFolder(doc.uri);
  const task = new vscode.Task({ type: 'studyRoom' }, folder || vscode.TaskScope.Workspace, 'Run ' + path.basename(file), 'Study Room',
    new vscode.ProcessExecution(process.execPath, [path.join(__dirname, 'run.js'), doc.languageId, file], { cwd: path.dirname(file), env: { ELECTRON_RUN_AS_NODE: '1' } }), []);
  task.presentationOptions = { focus: true, echo: false, clear: true, showReuseMessage: false, panel: vscode.TaskPanelKind.Dedicated };
  for (const t of vscode.tasks.taskExecutions) if (t.task.source === 'Study Room') t.terminate();
  // In a folder that is not trusted yet, VS Code asks about it here and does not run anything before a yes.
  await vscode.tasks.executeTask(task);
}

function connect(context) {
  if (laptop?.ready) { window.showInformationMessage('Your VS Code is already connected. Go back to your room in the browser.'); return; }
  return starting ||= start(context).finally(() => { starting = null; });
}
async function start(context) {
  const site = new URL(workspace.getConfiguration('studyRoom').get('site')).origin;
  if (!context.globalState.get('agreed')) {
    const yes = 'Connect';
    const answer = await window.showInformationMessage('Show this VS Code in your study room?', { modal: true, detail: `Your browser will show your files and terminal on ${new URL(site).host}. Only this computer can reach them. Friends see your code only if you share your screen.\n\nThis uses Microsoft's VS Code Server. By connecting you accept its license: https://aka.ms/vscode-server-license` }, yes);
    if (answer !== yes) return;
    await context.globalState.update('agreed', true);
  }
  let folder = workspace.workspaceFolders?.find((f) => f.uri.scheme === 'file')?.uri.fsPath;
  if (!folder) {
    const picked = await window.showOpenDialog({ canSelectFolders: true, canSelectFiles: false, openLabel: 'Use this folder', title: 'Which folder should your code go in?' });
    if (!picked) return;
    folder = picked[0].fsPath;
  }
  laptop = new Laptop({ site, folder, appRoot: vscode.env.appRoot, data: context.globalStorageUri.fsPath, own: context.extension, userExtensions: path.dirname(context.extensionPath), userSettings: path.join(context.globalStorageUri.fsPath, '..', '..', 'settings.json') });
  laptop.onStop = (why) => { disconnect(); if (why) window.showErrorMessage('Study Room disconnected: ' + why); };
  try {
    await window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'Connecting to your study room. The first time can take a few minutes.' }, () => laptop.start());
  } catch (e) { disconnect(); window.showErrorMessage('Study Room could not connect: ' + e.message); return; }
  commands.executeCommand('setContext', 'studyRoom.connected', true);
  status = window.createStatusBarItem(vscode.StatusBarAlignment.Left);
  status.text = '$(plug) Study Room connected'; status.tooltip = 'Keep VS Code open while you study. Click to disconnect.'; status.command = 'studyRoom.disconnect'; status.show();
  window.showInformationMessage('Connected. Go back to your room in the browser, and keep VS Code open.');
}
function disconnect() {
  const was = laptop; laptop = null; was?.stop();
  status?.dispose(); status = null;
  commands.executeCommand('setContext', 'studyRoom.connected', false);
}
