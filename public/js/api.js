// HTTP + WebSocket access to the IDE server.

export class Emitter {
  constructor() { this.handlers = new Map(); }
  on(ev, fn) { if (!this.handlers.has(ev)) this.handlers.set(ev, new Set()); this.handlers.get(ev).add(fn); return () => this.handlers.get(ev).delete(fn); }
  emit(ev, ...args) { for (const fn of this.handlers.get(ev) || []) { try { fn(...args); } catch (e) { console.error(e); } } }
}

// Every URL is relative to the page ('/api/x' is taken as 'api/x'), so the IDE also runs
// under a sub-path, e.g. /app/java-ide/i/<id>/ inside atf-web.
export const rel = (url) => new URL(String(url).replace(/^\/+/, ''), document.baseURI).href;

async function call(method, url, body) {
  const res = await fetch(rel(url), {
    method,
    headers: { 'X-IDE': '1', ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const ct = res.headers.get('content-type') || '';
  const data = ct.includes('json') ? await res.json() : await res.text();
  if (!res.ok) {
    // a route the server does not have (no JSON error of its own): the server runs older code
    // than this page, e.g. after an update while it kept running
    if (res.status === 404 && !ct.includes('json') && String(url).replace(/^\/+/, '').startsWith('api/'))
      throw Object.assign(new Error('the IDE’s server runs older code than this page (updated while it ran): reload the page; inside atf-web that restarts it'), { status: 404, stale: true });
    throw Object.assign(new Error((data && data.error) || res.statusText), { status: res.status });
  }
  return data;
}

export const api = {
  get: (url) => call('GET', url),
  post: (url, body) => call('POST', url, body ?? {}),
  put: (url, body) => call('PUT', url, body),
  del: (url) => call('DELETE', url),

  project: () => call('GET', '/api/project'),
  openProject: (root) => call('POST', '/api/project', { root }),
  browse: (dir) => call('GET', '/api/browse?dir=' + encodeURIComponent(dir || '')),
  tree: (path) => call('GET', '/api/tree?path=' + encodeURIComponent(path || '')),
  files: () => call('GET', '/api/files'),
  read: (path) => call('GET', '/api/file?path=' + encodeURIComponent(path)),
  write: (path, text) => call('PUT', '/api/file', { path, text }),
  create: (path, dir) => call('POST', '/api/file/create', { path, dir }),
  rename: (from, to) => call('POST', '/api/file/rename', { from, to }),
  remove: (path) => call('POST', '/api/file/delete', { path }),
  search: (opts) => call('POST', '/api/search', opts),
  index: (what, body) => call('POST', '/api/index/' + what, body),
  workspaceSymbols: (q, limit) => call('GET', `/api/index/workspace-symbols?q=${encodeURIComponent(q)}&limit=${limit || 200}`),
  endpoints: () => call('GET', '/api/index/endpoints'),
};

// Single multiplexed socket: {type:'lsp'|'lspStatus'|'fs'|'index'|...}
export class Socket extends Emitter {
  constructor() {
    super();
    this.ws = null;
    this.queue = [];
    this.connected = false;
    this.connect();
  }
  connect() {
    const u = new URL(rel('ws'));
    u.protocol = u.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(u.href);
    this.ws = ws;
    ws.onopen = () => {
      this.connected = true;
      for (const m of this.queue.splice(0)) ws.send(m);
      this.emit('open');
    };
    ws.onmessage = (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
      this.emit(msg.type, msg);
    };
    ws.onclose = () => {
      const was = this.connected;
      this.connected = false;
      if (was) this.emit('close');
      setTimeout(() => this.connect(), 1500);
    };
  }
  send(obj) {
    const s = JSON.stringify(obj);
    if (this.connected) this.ws.send(s); else this.queue.push(s);
  }
}
