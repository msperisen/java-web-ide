// Minimal LSP client running in the browser. Talks JSON-RPC through the
// IDE socket to the server-side bridge (jdtls or cafebabe), keeps Monaco models in sync and
// converts between LSP and Monaco data structures.

import { Emitter } from './api.js';

const monaco = window.monaco;

export class LspClient extends Emitter {
  constructor(socket) {
    super();
    this.socket = socket;
    this.nextId = 1;
    this.pending = new Map();
    this.capabilities = null;
    this.state = 'unknown';
    this.status = {};
    this.synced = new Map(); // uri string -> { model, disposable }
    this.diagnostics = new Map(); // uri -> diagnostics
    this.semanticLegend = null;

    socket.on('lsp', ({ payload }) => this.onMessage(payload));
    socket.on('lspStatus', (st) => {
      const was = this.state;
      const langsBefore = (this.status.languages || []).join();
      this.state = st.state;
      this.status = st;
      // another server (or its languages): open what it takes now
      if (this.capabilities && langsBefore !== (st.languages || []).join()) for (const [, s] of this.synced) if (!s.open) this.sendOpen(s.model);
      this.emit('status', st);
      if (st.state === 'ready' && was !== 'ready') this.emit('ready');
    });
    socket.on('lspCapabilities', ({ capabilities }) => {
      this.capabilities = capabilities;
      this.semanticLegend = capabilities.semanticTokensProvider?.legend || null;
      // (re)open documents that are already in tabs
      for (const [, s] of this.synced) { s.open = false; this.sendOpen(s.model); }
      this.emit('capabilities', capabilities);
    });
    socket.on('lspReset', () => { this.capabilities = null; for (const [, s] of this.synced) s.open = false; this.emit('reset'); });
    socket.on('lspRefresh', ({ what }) => this.emit('refresh', what));
    socket.on('close', () => {
      for (const [, p] of this.pending) p.reject(new Error('disconnected'));
      this.pending.clear();
      this.capabilities = null;
    });
  }

  get ready() { return !!this.capabilities && this.state === 'ready'; }
  // protocol is up (requests work, project import may still be running)
  get up() { return !!this.capabilities; }

  request(method, params, { timeout = 30000, token } = {}) {
    if (!this.capabilities) return Promise.reject(new Error('LSP not available'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(method + ' timed out')); }, timeout);
      this.pending.set(id, { resolve: (v) => { clearTimeout(timer); resolve(v); }, reject: (e) => { clearTimeout(timer); reject(e); } });
      if (token) token.onCancellationRequested?.(() => { this.notify('$/cancelRequest', { id }); });
      this.socket.send({ type: 'lsp', payload: { jsonrpc: '2.0', id, method, params } });
    });
  }
  notify(method, params) { this.socket.send({ type: 'lsp', payload: { jsonrpc: '2.0', method, params } }); }

  onMessage(msg) {
    if (msg.id !== undefined && msg.method === undefined) {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      if (msg.error) p.reject(Object.assign(new Error(msg.error.message), { code: msg.error.code }));
      else p.resolve(msg.result);
      return;
    }
    if (msg.id !== undefined && msg.method === 'workspace/applyEdit') {
      this.emit('applyEdit', msg.params.edit, (applied) => this.socket.send({ type: 'lsp', payload: { jsonrpc: '2.0', id: msg.id, result: { applied } } }));
      return;
    }
    if (msg.method === 'textDocument/publishDiagnostics') {
      this.diagnostics.set(normUri(msg.params.uri), msg.params.diagnostics);
      this.emit('diagnostics', msg.params);
      return;
    }
    if (msg.method === '$/progress') { this.emit('progress', msg.params); return; }
    if (msg.method === 'window/showMessage') { this.emit('message', msg.params); return; }
  }

  // --------------------------------------------------------- document sync
  /**
   * The LSP language of a file, if the running server takes it (its status names them):
   * java, groovy, pom.xml (pom), Spring's application*.yml / .properties (spring). Else null.
   */
  lspLanguage(model) {
    if (model.uri.scheme !== 'file') return null;
    const langs = this.status.languages || [];
    const name = model.uri.path.split('/').pop();
    const id = model.getLanguageId();
    if (id === 'java') return langs.includes('java') ? 'java' : null;
    if (id === 'groovy') return langs.includes('groovy') && !/\.gradle$|^Jenkinsfile$/.test(name) ? 'groovy' : null;
    if (name === 'pom.xml') return langs.includes('pom') ? 'xml' : null;
    if (/^(application|bootstrap)([-.][^/]*)?\.(ya?ml)$/.test(name)) return langs.includes('spring') ? 'yaml' : null;
    if (/^(application|bootstrap)([-.][^/]*)?\.properties$/.test(name)) return langs.includes('spring') ? 'properties' : null;
    return null;
  }
  /** A file any server could take: kept in sync once it is open (sent to the server while it takes it). */
  candidate(model) {
    if (model.uri.scheme !== 'file') return false;
    const name = model.uri.path.split('/').pop();
    return ['java', 'groovy'].includes(model.getLanguageId()) || name === 'pom.xml' || /^(application|bootstrap)([-.][^/]*)?\.(ya?ml|properties)$/.test(name);
  }
  isJava(model) { return model.getLanguageId() === 'java' && model.uri.scheme === 'file'; }

  track(model) {
    if (!this.candidate(model)) return;
    const key = model.uri.toString();
    if (this.synced.has(key)) return;
    const entry = { model, open: false, disposable: null };
    entry.disposable = model.onDidChangeContent((e) => {
      if (!this.capabilities || !entry.open) return;
      this.notify('textDocument/didChange', {
        textDocument: { uri: key, version: model.getVersionId() },
        contentChanges: e.changes.map((c) => ({ range: toLspRange(c.range), rangeLength: c.rangeLength, text: c.text })),
      });
    });
    this.synced.set(key, entry);
    if (this.capabilities) this.sendOpen(model);
  }
  sendOpen(model) {
    const s = this.synced.get(model.uri.toString());
    const languageId = this.lspLanguage(model);
    if (!s || !languageId) return;
    s.open = true;
    this.notify('textDocument/didOpen', { textDocument: { uri: model.uri.toString(), languageId, version: model.getVersionId(), text: model.getValue() } });
  }
  untrack(model) {
    const key = model.uri.toString();
    const s = this.synced.get(key);
    if (!s) return;
    s.disposable.dispose();
    this.synced.delete(key);
    if (this.capabilities && s.open) this.notify('textDocument/didClose', { textDocument: { uri: key } });
  }
  saved(model) {
    if (this.isSynced(model) && this.capabilities) this.notify('textDocument/didSave', { textDocument: { uri: model.uri.toString() } });
  }
  /** Sent to the running server (it takes this file). */
  isSynced(model) { return !!this.synced.get(model.uri.toString())?.open; }
}

// ------------------------------------------------------------ conversions
export function normUri(u) {
  try { const p = monaco.Uri.parse(u); return p.scheme === 'file' ? monaco.Uri.file(p.path).toString() : u; } catch { return u; }
}
export const toLspPos = (p) => ({ line: p.lineNumber - 1, character: p.column - 1 });
export const toLspRange = (r) => ({ start: { line: r.startLineNumber - 1, character: r.startColumn - 1 }, end: { line: r.endLineNumber - 1, character: r.endColumn - 1 } });
export const toRange = (r) => new monaco.Range(r.start.line + 1, r.start.character + 1, r.end.line + 1, r.end.character + 1);

const CK = () => monaco.languages.CompletionItemKind;
export function completionKind(k) {
  const K = CK();
  return ({
    1: K.Text, 2: K.Method, 3: K.Function, 4: K.Constructor, 5: K.Field, 6: K.Variable, 7: K.Class, 8: K.Interface,
    9: K.Module, 10: K.Property, 11: K.Unit, 12: K.Value, 13: K.Enum, 14: K.Keyword, 15: K.Snippet, 16: K.Color,
    17: K.File, 18: K.Reference, 19: K.Folder, 20: K.EnumMember, 21: K.Constant, 22: K.Struct, 23: K.Event,
    24: K.Operator, 25: K.TypeParameter,
  })[k] ?? K.Text;
}
export function symbolKind(k) {
  const S = monaco.languages.SymbolKind;
  return ({ 1: S.File, 2: S.Module, 3: S.Namespace, 4: S.Package, 5: S.Class, 6: S.Method, 7: S.Property, 8: S.Field, 9: S.Constructor, 10: S.Enum, 11: S.Interface, 12: S.Function, 13: S.Variable, 14: S.Constant, 15: S.String, 16: S.Number, 17: S.Boolean, 18: S.Array, 19: S.Object, 20: S.Key, 21: S.Null, 22: S.EnumMember, 23: S.Struct, 24: S.Event, 25: S.Operator, 26: S.TypeParameter })[k] ?? S.Variable;
}
// LSP SymbolKind -> our css kind names
export function kindName(k) {
  return ({ 5: 'class', 6: 'method', 7: 'field', 8: 'field', 9: 'constructor', 10: 'enum', 11: 'interface', 12: 'method', 13: 'variable', 14: 'field', 22: 'enumConstant', 23: 'record', 4: 'package', 3: 'package', 1: 'file', 2: 'package', 26: 'class' })[k] || 'variable';
}

export function markdownOf(contents) {
  if (!contents) return [];
  const arr = Array.isArray(contents) ? contents : [contents];
  return arr.map((c) => {
    if (typeof c === 'string') return { value: c };
    if (c.kind) return { value: c.value };
    if (c.language) return { value: '```' + c.language + '\n' + c.value + '\n```' };
    return { value: String(c.value ?? '') };
  }).filter((m) => m.value);
}
