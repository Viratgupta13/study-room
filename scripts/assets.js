// Copies VS Code (the open source web build) and Python from node_modules into public/, where the site serves them.
import fs from 'node:fs';
import { createHash } from 'node:crypto';

const version = (p) => JSON.parse(fs.readFileSync(`node_modules/${p}/package.json`)).version;
const code = version('vscode-web'), python = version('pyodide');
// The versions are in the addresses, so browsers can keep the files for good.
const page = fs.readFileSync('public/code/index.html', 'utf8'), runner = fs.readFileSync('public/code/python-worker.js', 'utf8');
if (!page.includes(`/vscode/${code}/`) || !runner.includes(`'${python}'`)) throw new Error('Update the version numbers in public/code/ first.');

function copy(to, done) {
  if (fs.existsSync(to + '/LICENSE')) return; // copied last, so it marks a finished copy
  fs.rmSync(to.split('/').slice(0, 2).join('/'), { recursive: true, force: true });
  fs.mkdirSync(to, { recursive: true });
  done();
}
copy('public/vscode/' + code, () => {
  const from = 'node_modules/vscode-web/', to = `public/vscode/${code}/`;
  for (const d of ['out', 'extensions']) fs.cpSync(from + 'dist/' + d, to + d, { recursive: true });
  fs.cpSync(from + 'dist/node_modules', to + 'modules', { recursive: true }); // hosts skip folders called node_modules
  fs.copyFileSync(from + 'LICENSE', to + 'LICENSE');
});
copy('public/python/' + python, () => {
  const from = 'node_modules/pyodide/', to = `public/python/${python}/`;
  for (const f of ['pyodide.mjs', 'pyodide.asm.mjs', 'pyodide.asm.wasm', 'python_stdlib.zip', 'pyodide-lock.json']) fs.copyFileSync(from + f, to + f);
  fs.writeFileSync(to + 'LICENSE', 'Pyodide is licensed under the Mozilla Public License 2.0. Source: https://github.com/pyodide/pyodide\n');
});

// Some providers in India reach this site through Europe, which makes big files very slow. The biggest ones come from
// jsDelivr first. Browsers refuse them if they differ in any way from the copies here, and then use the copies.
const cdn = {};
for (const [own, url] of [
  [`/vscode/${code}/out/vs/workbench/workbench.web.main.js`, `https://cdn.jsdelivr.net/npm/vscode-web@${code}/dist/out/vs/workbench/workbench.web.main.js`],
  ...['pyodide.asm.wasm', 'python_stdlib.zip'].map((f) => [`/python/${python}/${f}`, `https://cdn.jsdelivr.net/pyodide/v${python}/full/${f}`]),
]) cdn[own] = { url, integrity: 'sha384-' + createHash('sha384').update(fs.readFileSync('public' + own)).digest('base64') };
fs.writeFileSync('public/code/cdn.js', `// Made by scripts/assets.js\nexport default ${JSON.stringify(cdn, null, 2)};\n`);
