// Compiles and runs one file with the tools on this computer. Started in a VS Code terminal by extension.js.
const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const [language, file] = process.argv.slice(2);
const win = process.platform === 'win32', mac = process.platform === 'darwin';
const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
const dir = path.dirname(file), base = path.basename(file, path.extname(file));
const build = fs.mkdtempSync(path.join(os.tmpdir(), 'study-room-')), program = path.join(build, win ? base + '.exe' : base);
process.on('exit', () => fs.rmSync(build, { recursive: true, force: true }));
process.on('SIGINT', () => {}); // Ctrl+C is for the program; this still cleans up after it

const works = (cmd, args) => { const r = spawnSync(cmd, args, { env, stdio: 'ignore' }); return !r.error && r.status === 0; };
const find = (tools) => tools.find(([cmd, args = ['--version']]) => works(cmd, args))?.[0];
function need(tools, name, where) {
  const found = find(tools);
  if (found) return found;
  console.error(`${name} is not installed on this computer, so this file cannot run yet.\nGet it here: ${where}\nThen close VS Code completely and open it again.`);
  process.exit(127);
}
function go(cmd, args, options = {}) {
  const r = spawnSync(cmd, args, { cwd: dir, env, stdio: 'inherit', ...options });
  if (r.error) { console.error(r.error.message); process.exit(1); }
  return r.status ?? 1;
}
const compiled = (code) => { if (code) process.exit(code); };
const GCC = win ? 'https://code.visualstudio.com/docs/cpp/config-mingw' : mac ? 'run "xcode-select --install" in a terminal' : 'run "sudo apt install build-essential" in a terminal';

const languages = {
  python: () => go(need(win ? [['py'], ['python']] : [['python3'], ['python']], 'Python', 'https://www.python.org/downloads/'), [file]),
  java() {
    need([['javac', ['-version']]], 'Java (JDK)', 'https://adoptium.net/');
    // Other classes in the same project are found from the folder where the package starts.
    const source = fs.readFileSync(file, 'utf8'), pack = /^\s*package\s+([\w.]+)\s*;/m.exec(source)?.[1];
    const root = pack ? path.resolve(dir, ...pack.split('.').map(() => '..')) : dir;
    compiled(go('javac', ['-encoding', 'UTF-8', '-d', build, '-sourcepath', root, file]));
    // The class to start is usually named like the file, but beginners' files often are not.
    const classes = [base, ...[...source.matchAll(/\b(?:class|record|enum|interface)\s+(\w+)/g)].map((m) => m[1])];
    const main = classes.find((c) => { const f = path.join(build, ...(pack?.split('.') || []), c + '.class'); return fs.existsSync(f) && fs.readFileSync(f).includes('([Ljava/lang/String;)V'); }) || base;
    return go('java', ['-cp', build + path.delimiter + root, pack ? pack + '.' + main : main]);
  },
  c() { compiled(go(need([['gcc'], ['clang']], 'A C compiler', GCC), [file, '-g', '-o', program, ...(win ? [] : ['-lm'])])); return go(program, []); },
  cpp() { compiled(go(need([['g++'], ['clang++']], 'A C++ compiler', GCC), ['-std=c++17', '-idirafter', path.join(__dirname, 'include'), file, '-g', '-o', program])); return go(program, []); },
  csharp() {
    need([['dotnet']], 'C# (.NET 10 or newer)', 'https://dotnet.microsoft.com/download');
    // Inside a project, run the project; a single file runs on its own.
    const project = fs.readdirSync(dir).some((f) => f.endsWith('.csproj'));
    return go('dotnet', project ? ['run'] : ['run', file]);
  },
  javascript: () => go(need([['node']], 'Node.js', 'https://nodejs.org/'), [file]),
  typescript: () => go(need([['node']], 'Node.js (22.18 or newer)', 'https://nodejs.org/'), [file]),
  go: () => go(need([['go', ['version']]], 'Go', 'https://go.dev/dl/'), ['run', file]),
  ruby: () => go(need([['ruby']], 'Ruby', 'https://www.ruby-lang.org/'), [file]),
  php: () => go(need([['php']], 'PHP', 'https://www.php.net/downloads'), [file]),
  shellscript: () => go(need([['bash']], 'Bash', 'https://git-scm.com/downloads'), [file]),
};
process.exit(languages[language]());
