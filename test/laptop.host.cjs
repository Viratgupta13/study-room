// Runs inside the real VS Code app and connects it the way the Connect command does, without the two questions.
const vscode = require('vscode');
const fs = require('fs');
const path = require('path');
exports.run = async () => {
  const own = vscode.extensions.getExtension('viratgupta.study-room'), { Laptop } = require(path.join(own.extensionPath, 'laptop.js'));
  await own.activate();
  if (!(await vscode.commands.getCommands()).includes('studyRoom.connect')) throw new Error('no Connect command');
  const { T_DIR: dir, T_SITE: site, T_EXT: userExtensions } = process.env;
  const laptop = new Laptop({ site, folder: path.join(dir, 'college'), appRoot: vscode.env.appRoot, data: path.join(dir, 'data'), own, userExtensions, userSettings: path.join(dir, 'settings.json') });
  try { await laptop.start(); fs.writeFileSync(path.join(dir, 'ready'), String(laptop.port)); } catch (e) { fs.writeFileSync(path.join(dir, 'failed'), e.stack); throw e; }
  while (!fs.existsSync(path.join(dir, 'stop'))) await new Promise((r) => setTimeout(r, 300));
  laptop.stop(); await new Promise((r) => setTimeout(r, 1000));
};
