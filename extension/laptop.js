// Runs VS Code's own web version on this computer and lets one website show it.
//
// Whoever reaches this has the files and the terminal, so: it listens on this computer only, the address holds
// a secret that is told to that one website only, and no other website may frame it or call it.
const http = require('http');
const net = require('net');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { randomBytes } = require('crypto');

const PORTS = [43110, 43111, 43112]; // the website looks for us here
const win = process.platform === 'win32';

class Laptop {
  ready = false; stopped = false; sockets = new Set();
  constructor(options) { Object.assign(this, options); }

  async start() {
    this.secret = '/' + randomBytes(24).toString('hex');
    this.token = randomBytes(24).toString('hex'); // VS Code's own lock. Its secret path alone does not stop anyone.
    this.cookies = new Map([['vscode-tkn', this.token]]);
    fs.mkdirSync(this.data, { recursive: true, mode: 0o700 });
    await this.prepare();
    await this.listen();
    await this.launch();
    this.ready = true;
  }

  // The person's own extensions and settings, copied so that nothing here can break their normal VS Code.
  async prepare() {
    const to = path.join(this.data, 'server/extensions'), list = path.join(to, 'extensions.json');
    fs.mkdirSync(to, { recursive: true });
    const read = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return []; } };
    const own = { identifier: { id: this.own.id.toLowerCase() }, version: this.own.packageJSON.version, relativeLocation: path.basename(this.own.extensionPath), from: this.own.extensionPath };
    const theirs = read(path.join(this.userExtensions, 'extensions.json')).filter((e) => e.relativeLocation && e.identifier.id.toLowerCase() !== own.identifier.id)
      .map((e) => ({ ...e, from: path.join(this.userExtensions, e.relativeLocation) }));
    const entries = new Map(read(list).map((e) => [e.identifier.id.toLowerCase(), e]));
    for (const { from, ...e } of [...theirs, own]) {
      const dir = path.join(to, e.relativeLocation);
      if (!fs.existsSync(from)) continue;
      if (!fs.existsSync(dir)) {
        await fs.promises.cp(from, dir + '.part', { recursive: true, force: true, mode: fs.constants.COPYFILE_FICLONE });
        fs.renameSync(dir + '.part', dir);
      }
      entries.set(e.identifier.id.toLowerCase(), { ...e, location: { $mid: 1, path: (win ? '/' : '') + dir.replace(/\\/g, '/'), scheme: 'file' } });
    }
    fs.writeFileSync(list, JSON.stringify([...entries.values()]));
    const settings = path.join(this.data, 'server/data/Machine/settings.json');
    fs.mkdirSync(path.dirname(settings), { recursive: true });
    if (fs.existsSync(this.userSettings)) fs.copyFileSync(this.userSettings, settings); else fs.rmSync(settings, { force: true });
  }

  async listen() {
    this.server = http.createServer((req, res) => this.request(req, res));
    this.server.on('upgrade', (req, socket, head) => this.upgrade(req, socket, head));
    this.server.on('connection', (s) => { this.sockets.add(s); s.on('close', () => this.sockets.delete(s)); });
    for (const port of PORTS) {
      const ok = await new Promise((done) => {
        const no = () => done(false);
        this.server.once('error', no);
        this.server.listen(port, '127.0.0.1', () => { this.server.off('error', no); done(true); });
      });
      if (ok) { this.port = port; this.origin = 'http://127.0.0.1:' + port; return; }
    }
    throw new Error('it is already connected from another VS Code window.');
  }

  async launch() {
    const name = win ? 'code-tunnel.exe' : 'code-tunnel';
    let dir = this.appRoot, tool = '';
    for (let i = 0; i < 5 && !tool; i++, dir = path.dirname(dir)) if (fs.existsSync(path.join(dir, 'bin', name))) tool = path.join(dir, 'bin', name);
    if (!tool) throw new Error('this version of VS Code has no web version. Install VS Code from code.visualstudio.com.');
    const inner = net.createServer(); // a free port
    await new Promise((r) => inner.listen(0, '127.0.0.1', r));
    this.inner = inner.address().port;
    await new Promise((r) => inner.close(r));
    const tokenFile = path.join(this.data, 'token');
    fs.writeFileSync(tokenFile, this.token, { mode: 0o600 });
    const env = { ...process.env, STUDY_ROOM_INSIDE: '1' };
    for (const k of Object.keys(env)) if (/^(VSCODE_|ELECTRON_)/.test(k)) delete env[k];
    this.child = spawn(tool, ['serve-web', '--host', '127.0.0.1', '--port', String(this.inner), '--server-base-path', this.secret, '--connection-token-file', tokenFile,
      '--cli-data-dir', path.join(this.data, 'cli'), '--server-data-dir', path.join(this.data, 'server'), '--accept-server-license-terms', '--disable-telemetry'],
    { detached: !win, windowsHide: true, stdio: ['ignore', fs.openSync(path.join(this.data, 'server.log'), 'w'), fs.openSync(path.join(this.data, 'server-errors.log'), 'w')], env });
    const ended = new Promise((_, no) => {
      this.child.on('error', no);
      this.child.on('exit', () => { no(new Error('VS Code web did not start. See ' + path.join(this.data, 'server-errors.log'))); if (this.ready) this.onStop?.('VS Code web stopped.'); });
    });
    ended.catch(() => {});
    // The first request makes it download its web version.
    const up = async () => {
      for (let i = 0; i < 600 && !this.stopped; i++) {
        const ok = await new Promise((done) => {
          const r = http.get({ host: '127.0.0.1', port: this.inner, path: this.secret + '/', headers: this.inward({}) }, (x) => { x.resume(); done(x.statusCode === 200); });
          r.on('error', () => done(false));
        });
        if (ok) return;
        await new Promise((r) => setTimeout(r, 500));
      }
      throw new Error(this.stopped ? 'it was stopped.' : 'it took too long. Check your internet and try again.');
    };
    await Promise.race([up(), ended]);
  }

  opensFrame(req) { return req.method === 'GET' && req.headers['sec-fetch-dest'] === 'iframe' && req.headers['sec-fetch-mode'] === 'navigate' && !req.headers.upgrade; }

  inward(headers) {
    // Browsers do not keep cookies for a frame like this one, so they are kept here.
    return { ...headers, host: '127.0.0.1:' + this.port, cookie: [...this.cookies].map((c) => c.join('=')).join('; ') };
  }
  allowed(req) {
    if (req.headers.host !== '127.0.0.1:' + this.port) return false;
    if (req.headers.origin && req.headers.origin !== this.origin) return false;
    // VS Code refuses everything that comes from another website. The one exception made here is opening its page in a frame,
    // and the frame-ancestors rule below makes browsers refuse that frame on any site but ours.
    if (req.headers['sec-fetch-site'] === 'cross-site' && !this.opensFrame(req)) return false;
    return this.ready && (req.url.startsWith(this.secret + '/') || req.url.startsWith(this.secret + '?'));
  }

  request(req, res) {
    if (req.url === '/hello') return this.hello(req, res);
    if (!this.allowed(req)) { res.writeHead(403); return res.end('Not allowed'); }
    const out = http.request({ host: '127.0.0.1', port: this.inner, path: req.url, method: req.method, headers: { ...this.inward(req.headers), ...(this.opensFrame(req) && { 'sec-fetch-site': 'same-origin', 'accept-encoding': 'identity' }) } }, (r) => {
      const headers = { ...r.headers };
      delete headers['x-frame-options']; delete headers['set-cookie'];
      for (const c of r.headers['set-cookie'] || []) { const [, name, value] = /^([^=]+)=([^;]*)/.exec(c) || []; if (name && name !== 'vscode-tkn') this.cookies.set(name, value); }
      // Every policy stays, except the part about who may frame it, which becomes ours.
      const policies = (r.headersDistinct['content-security-policy'] || []).map((p) => p.split(';').filter((d) => d.trim() && !d.trim().startsWith('frame-ancestors')).join(';')).filter(Boolean);
      headers['content-security-policy'] = [...policies, `frame-ancestors 'self' ${this.site}`];
      if (!this.opensFrame(req) || r.statusCode !== 200) { res.writeHead(r.statusCode, headers); return r.pipe(res); }
      // The page normally reads the token from its cookie. A frame has none, so it gets it in its settings.
      let html = ''; r.setEncoding('utf8');
      r.on('data', (c) => { html += c; });
      r.on('end', () => {
        delete headers['content-length']; headers['cache-control'] = 'no-store';
        res.writeHead(200, headers);
        res.end(html.replace(/(id="vscode-workbench-web-configuration" data-settings=")([^"]*)/, (_, start, text) => start + this.pageSettings(text)));
      });
    });
    out.on('error', () => (res.headersSent ? res.destroy() : (res.writeHead(502), res.end())));
    res.on('close', () => out.destroy());
    req.pipe(out);
  }

  pageSettings(text) {
    const s = JSON.parse(text.replace(/&quot;/g, '"').replace(/&amp;/g, '&'));
    s.connectionToken = this.token;
    // Half a screen is small, so these start closed. The person's own settings still win.
    s.configurationDefaults = { 'workbench.colorTheme': 'Default Dark Modern', 'workbench.startupEditor': 'none', 'workbench.secondarySideBar.defaultVisibility': 'hidden', 'window.commandCenter': false, 'workbench.layoutControl.enabled': false, 'editor.minimap.enabled': false, ...s.configurationDefaults };
    return JSON.stringify(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;');
  }
  folderPath() { return (win ? '/' : '') + this.folder.replace(/\\/g, '/'); }

  // Tells the study room website, and no other, where this VS Code is.
  hello(req, res) {
    if (req.headers.host !== '127.0.0.1:' + this.port || req.headers.origin !== this.site) { res.writeHead(403); return res.end(); }
    const headers = { 'access-control-allow-origin': this.site, 'access-control-allow-private-network': 'true', 'access-control-allow-local-network': 'true', vary: 'Origin', 'cache-control': 'no-store', 'content-type': 'application/json' };
    res.writeHead(req.method === 'OPTIONS' ? 204 : 200, headers);
    if (req.method !== 'GET') return res.end();
    res.end(JSON.stringify(this.ready ? { ready: true, name: path.basename(this.folder), url: `${this.origin}${this.secret}/?folder=${encodeURIComponent(this.folderPath())}` } : { ready: false }));
  }

  upgrade(req, socket, head) {
    socket.on('error', () => {});
    if (!this.allowed(req)) return socket.destroy();
    const up = net.connect(this.inner, '127.0.0.1', () => {
      const lines = [`${req.method} ${req.url} HTTP/1.1`];
      for (const [k, v] of Object.entries(this.inward(req.headers))) lines.push(`${k}: ${v}`);
      up.write(lines.join('\r\n') + '\r\n\r\n'); up.write(head);
      up.pipe(socket).pipe(up);
    });
    up.on('error', () => socket.destroy()); socket.on('close', () => up.destroy());
  }

  stop() {
    if (this.stopped) return;
    this.stopped = true; this.ready = false;
    this.server?.close(); for (const s of this.sockets) s.destroy();
    if (!this.child || this.child.exitCode !== null) return;
    // It starts helpers of its own, so the whole group goes.
    if (win) spawn('taskkill', ['/pid', String(this.child.pid), '/t', '/f'], { windowsHide: true });
    else try { process.kill(-this.child.pid); } catch {}
  }
}
module.exports = { Laptop };
