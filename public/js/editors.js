// Editor area: one Monaco editor instance, one model per open file, tabs,
// saving, navigation history (back/forward), recent files and read-only
// library sources (jdt:// URIs from jdtls; cafebabe's are files in its cache).

import { api, Emitter } from './api.js';
import { h, basename, dirname, fileIconClass, toast, contextMenu, localGet, localSet } from './util.js';
import { languageFor } from './languages.js';

const monaco = window.monaco;

export class Editors extends Emitter {
  constructor(ide) {
    super();
    this.ide = ide;
    this.tabs = []; // file tabs and diff tabs ({kind: 'diff'}), in the order shown
    this.active = null; // the file tab (the editor's), also while a diff tab is in front
    this.shown = null; // the tab in front: a file tab, or a diff tab
    this.back = [];
    this.fwd = [];
    this.recent = localGet('recent', []);
    this.tabsEl = document.getElementById('tabs');
    this.welcome = document.getElementById('welcome');
    this.loading = new Map(); // uri -> Promise<model>

    this.editor = monaco.editor.create(document.getElementById('editor'), {
      model: null,
      automaticLayout: true,
      theme: ide.theme === 'light' ? 'ide-light' : 'ide-dark',
      fontFamily: '"JetBrains Mono", "SF Mono", Menlo, Monaco, Consolas, monospace',
      fontSize: 13,
      lineHeight: 20,
      fontLigatures: false,
      minimap: { enabled: false },
      scrollBeyondLastLine: false,
      renderWhitespace: 'selection',
      rulers: [120],
      'semanticHighlighting.enabled': true,
      gotoLocation: { multiple: 'peek', multipleDefinitions: 'peek', multipleReferences: 'peek' },
      definitionLinkOpensInPeek: false,
      suggest: { showStatusBar: true, preview: true, snippetsPreventQuickSuggestions: false },
      quickSuggestions: { other: true, comments: false, strings: false },
      suggestOnTriggerCharacters: true,
      inlayHints: { enabled: 'on' },
      stickyScroll: { enabled: true },
      bracketPairColorization: { enabled: false },
      guides: { indentation: true, bracketPairs: false },
      smoothScrolling: true,
      cursorSmoothCaretAnimation: 'off',
      mouseWheelZoom: true,
      wordBasedSuggestions: 'currentDocument',
      fixedOverflowWidgets: true,
      padding: { top: 4 },
    });

    // Monaco asks us to open other files (go to definition, peek "open", etc.)
    monaco.editor.registerEditorOpener({
      openCodeEditor: (source, resource, selectionOrPosition) => {
        let sel = null;
        if (selectionOrPosition) {
          sel = monaco.Range.isIRange(selectionOrPosition)
            ? selectionOrPosition
            : { startLineNumber: selectionOrPosition.lineNumber, startColumn: selectionOrPosition.column, endLineNumber: selectionOrPosition.lineNumber, endColumn: selectionOrPosition.column };
        }
        this.open(resource, { selection: sel });
        return true;
      },
    });

    this.editor.onDidChangeCursorPosition((e) => { this.emit('cursor', e.position); this.trackCursor(e.position); });
    this.editor.onDidChangeModelContent(() => {
      this.renderTabs();
      // an edit: its place is kept for Back once the cursor leaves it; the cursor moves the edit makes are no jump
      this.editing = true;
      queueMicrotask(() => {
        this.editing = false;
        const p = this.editor.getPosition();
        if (p && this.active) { this.editedAt = { uri: this.active.uri, line: p.lineNumber, col: p.column }; this.here = this.editedAt; }
      });
    });
    window.addEventListener('beforeunload', (e) => { if (this.tabs.some((t) => this.isDirty(t))) { e.preventDefault(); e.returnValue = ''; } });
    this.renderTabs();
  }

  // ------------------------------------------------------------ uris
  get root() { return this.ide.project.root; }
  uriFor(rel) { return monaco.Uri.file(this.root + '/' + rel); }
  relOf(uri) {
    if (typeof uri === 'string') uri = monaco.Uri.parse(uri);
    if (uri.scheme !== 'file') return null;
    const p = uri.path;
    const root = monaco.Uri.file(this.root).path;
    if (p === root) return '';
    if (!p.startsWith(root + '/')) return null;
    return p.slice(root.length + 1);
  }
  // LSP uri string for a model (library classes keep their original jdt:// uri)
  lspUri(model) { return model.uri.scheme === 'jdt' ? model.uri.query : model.uri.toString(); }
  // Monaco uri for a uri string coming from the LSP
  fromLspUri(s) {
    if (s.startsWith('jdt:')) {
      const m = /^jdt:\/\/contents\/([^?]*)/.exec(s);
      const path = m ? '/' + decodeURIComponent(m[1]) : '/library.class';
      return monaco.Uri.from({ scheme: 'jdt', authority: 'contents', path, query: s });
    }
    const u = monaco.Uri.parse(s);
    return u.scheme === 'file' ? monaco.Uri.file(u.path) : u;
  }

  // ------------------------------------------------------------ models
  async ensureModel(uri) {
    if (typeof uri === 'string') uri = this.uriFor(uri);
    const existing = monaco.editor.getModel(uri);
    if (existing) return existing;
    const key = uri.toString();
    if (this.loading.has(key)) return this.loading.get(key);
    const p = (async () => {
      if (uri.scheme === 'jdt') {
        const text = await this.ide.lsp.request('java/classFileContents', { uri: uri.query }, { timeout: 60000 });
        const m = monaco.editor.getModel(uri) || monaco.editor.createModel(text || '// no source available', 'java', uri);
        m.__readOnly = true;
        return m;
      }
      const rel = this.relOf(uri);
      if (rel === null && uri.scheme === 'file' && this.ide.lsp.status.server === 'cafebabe') {
        // cafebabe's library and JDK sources (and decompiled classes): files in its cache
        const f = await api.get(`/api/lsp/file?path=${encodeURIComponent(uri.path)}`);
        const m = monaco.editor.getModel(uri) || monaco.editor.createModel(f.text, languageFor(uri.path), uri);
        m.__readOnly = true;
        return m;
      }
      if (rel === null) throw new Error('File is outside the workspace: ' + uri.path);
      const f = await api.read(rel);
      if (f.binary) throw new Error('Binary file: ' + rel);
      const m = monaco.editor.getModel(uri) || monaco.editor.createModel(f.text, languageFor(rel), uri);
      m.__diskText = f.text;
      m.__savedVersion = m.getAlternativeVersionId();
      return m;
    })();
    this.loading.set(key, p);
    try { return await p; } finally { this.loading.delete(key); }
  }

  // Make sure models exist for a list of uris (needed for Monaco peek views)
  async ensureModels(uris) {
    const unique = [...new Map(uris.map((u) => [u.toString(), u])).values()];
    await Promise.all(unique.map((u) => this.ensureModel(u).catch(() => null)));
  }

  // ------------------------------------------------------------ tabs
  findTab(uri) { const k = uri.toString(); return this.tabs.find((t) => t.kind !== 'diff' && t.uri.toString() === k); }

  isDirty(tab) { return tab.kind !== 'diff' && !tab.readOnly && tab.model.getAlternativeVersionId() !== tab.model.__savedVersion; }

  // ------------------------------------------------------------ diff tabs
  /** A new diff tab (after the tab in front); the diff viewer fills it. */
  addDiffTab(props) {
    const tab = { kind: 'diff', id: Math.random().toString(36).slice(2), title: 'Diff', rel: null, readOnly: true, ...props };
    const idx = this.shown ? this.tabs.indexOf(this.shown) + 1 : this.tabs.length;
    this.tabs.splice(idx, 0, tab);
    return tab;
  }
  /** A diff tab in front (the diff viewer shows it); the file tab stays this.active. */
  showDiff(tab) {
    if (this.shown && this.shown.kind !== 'diff' && this.shown === this.active) this.active.viewState = this.editor.saveViewState();
    this.shown = tab;
    this.welcome.classList.add('hidden');
    this.renderTabs();
  }
  /** Any tab to the front. */
  select(tab, opts = {}) {
    if (tab.kind === 'diff') return this.ide.git.diff.showTab(tab, opts);
    return this.activate(tab, opts);
  }

  currentLocation() {
    if (!this.active) return null;
    const p = this.editor.getPosition();
    return { uri: this.active.uri, line: p ? p.lineNumber : 1, col: p ? p.column : 1 };
  }

  // open(relPath | Uri, { selection, line, col, noHistory, focus })
  async open(target, opts = {}) {
    let uri = typeof target === 'string' ? this.uriFor(target) : target;
    if (uri.scheme === 'file') uri = monaco.Uri.file(uri.path);
    const sameFile = this.active && this.active.uri.toString() === uri.toString();
    if (!opts.noHistory) {
      const cur = this.currentLocation();
      if (cur && !(sameFile && !opts.selection && !opts.line)) this.remember(cur);
    }
    let tab = this.findTab(uri);
    if (!tab) {
      let model;
      try { model = await this.ensureModel(uri); } catch (e) { toast(e.message, 'error'); return null; }
      // opened meanwhile (a double click opens twice while the file loads): that tab
      const opened = this.findTab(uri);
      if (opened) { this.activate(opened, opts); return opened; }
      const rel = this.relOf(uri);
      const title = rel !== null ? basename(rel) : basename(uri.path);
      tab = { uri, model, rel, title, readOnly: !!model.__readOnly || rel === null, viewState: null };
      const idx = this.active ? this.tabs.indexOf(this.active) + 1 : this.tabs.length;
      this.tabs.splice(idx, 0, tab);
      this.ide.lsp.track(model);
      if (rel !== null) this.addRecent(rel);
    }
    this.activate(tab, opts);
    return tab;
  }

  activate(tab, opts = {}) {
    // a diff tab in front steps back (it stays open)
    if (this.shown?.kind === 'diff') this.ide.git.diff.hide();
    this.shown = tab;
    if (this.active && this.active !== tab) this.active.viewState = this.editor.saveViewState();
    const changed = this.active !== tab;
    this.active = tab;
    this.ide.markdown?.show(tab); // a Markdown file: its view (source, split, preview)
    let sel = opts.selection;
    if (!sel && opts.line) sel = { startLineNumber: opts.line, startColumn: opts.col || 1, endLineNumber: opts.endLine || opts.line, endColumn: opts.endCol || opts.col || 1 };
    // the place opened is where open() said: no jump of its own for Back
    this.quietly(() => {
      if (this.editor.getModel() !== tab.model) {
        this.editor.setModel(tab.model);
        if (tab.viewState) this.editor.restoreViewState(tab.viewState);
      }
      this.applyReadOnly();
      if (sel) {
        this.editor.setSelection(sel);
        this.editor.revealRangeInCenterIfOutsideViewport(sel, monaco.editor.ScrollType.Smooth);
        this.flashLine(sel.startLineNumber);
      }
    });
    if (sel) this.ide.markdown?.reveal({ line: sel.startLineNumber });
    if (opts.focus !== false) this.focus();
    this.welcome.classList.add('hidden');
    if (tab.rel) this.addRecent(tab.rel);
    this.renderTabs();
    if (changed) this.emit('active', tab);
    this.emit('navigate', tab);
  }

  /** Not to be changed: a library's source, or text under a Markdown preview (changed unseen). */
  applyReadOnly() { this.editor.updateOptions({ readOnly: !!this.active && (this.active.readOnly || !!this.ide.markdown?.previewOnly()) }); }
  /** The focus to the file in front: the editor, or the Markdown preview shown instead of it. */
  focus() {
    if (this.ide.markdown?.previewOnly()) this.ide.markdown.el.focus({ preventScroll: true });
    else this.editor.focus();
  }

  flashLine(line) {
    const ids = this.editor.deltaDecorations([], [{ range: new monaco.Range(line, 1, line, 1), options: { isWholeLine: true, className: 'ide-highlight-line' } }]);
    setTimeout(() => this.editor.deltaDecorations(ids, []), 900);
  }

  async close(tab, { force = false } = {}) {
    if (!tab) return;
    if (tab.kind === 'diff') return this.closeDiff(tab);
    if (!force && this.isDirty(tab)) {
      const choice = await this.ide.dialogs.choice(`Save changes to ${tab.title}?`, ['Save', "Don't Save", 'Cancel']);
      if (choice === 'Cancel' || choice === null) return false;
      if (choice === 'Save') { const ok = await this.save(tab); if (!ok) return false; }
    }
    const i = this.tabs.indexOf(tab);
    this.tabs.splice(i, 1);
    this.ide.lsp.untrack(tab.model);
    if (this.isDirty(tab) && tab.rel) api.index('revert', { path: tab.rel }).catch(() => {});
    // keep the model if Monaco peek/other uses might need it? dispose to free memory
    if (!tab.readOnly) tab.model.dispose();
    if (this.active === tab) {
      this.active = null;
      if (this.shown === tab) {
        this.shown = null;
        const next = this.tabs[Math.min(i, this.tabs.length - 1)];
        if (next) this.select(next, { focus: true });
        else this.nothingShown();
      } else {
        // a diff tab is in front: the editor holds no file any more
        this.editor.setModel(null);
        this.emit('active', null);
      }
    }
    this.renderTabs();
    return true;
  }
  closeDiff(tab) {
    const i = this.tabs.indexOf(tab);
    if (i < 0) return true;
    this.tabs.splice(i, 1);
    const wasShown = this.shown === tab;
    this.ide.git.diff.dropTab(tab);
    if (wasShown) {
      this.shown = null;
      // back to the file tab that was in front before, else the neighbour
      const next = (this.active && this.tabs.includes(this.active) ? this.active : null) || this.tabs[Math.min(i, this.tabs.length - 1)];
      if (next) this.select(next, { focus: true });
      else this.nothingShown();
    }
    this.renderTabs();
    return true;
  }
  nothingShown() {
    this.active = null;
    this.editor.setModel(null);
    this.welcome.classList.remove('hidden');
    this.emit('active', null);
  }
  async closeOthers(tab) { for (const t of [...this.tabs]) if (t !== tab) if ((await this.close(t)) === false) return; }
  async closeAll() { for (const t of [...this.tabs]) if ((await this.close(t)) === false) return; }

  async save(tab = this.active) {
    if (!tab || tab.readOnly) return true;
    const text = tab.model.getValue();
    try {
      await api.write(tab.rel, text);
      tab.model.__savedVersion = tab.model.getAlternativeVersionId();
      tab.model.__diskText = text;
      this.ide.lsp.saved(tab.model);
      this.renderTabs();
      this.emit('saved', tab);
      return true;
    } catch (e) {
      toast('Save failed: ' + e.message, 'error');
      return false;
    }
  }
  async saveAll() { for (const t of this.tabs) if (this.isDirty(t)) await this.save(t); }

  // a file changed on disk (watcher)
  /**
   * An open file back to what is on disk, its unsaved edits dropped (after a rollback): gone
   * from disk (an added file rolled back), its tab closes.
   */
  async revertToDisk(rel) {
    const tab = this.findTab(this.uriFor(rel));
    if (!tab || tab.readOnly) return;
    let f;
    try { f = await api.read(rel); } catch { return this.close(tab, { force: true }); }
    const model = tab.model;
    if (model.getValue() !== f.text) model.pushEditOperations([], [{ range: model.getFullModelRange(), text: f.text ?? '' }], () => null);
    model.__diskText = f.text;
    model.__savedVersion = model.getAlternativeVersionId();
    api.index('revert', { path: rel }).catch(() => {});
    this.renderTabs();
    this.ide.tree?.render();
  }

  async externalChange(rel, kind) {
    const uri = this.uriFor(rel);
    const model = monaco.editor.getModel(uri);
    if (!model) return;
    const tab = this.findTab(uri);
    if (kind === 'deleted') { if (tab && !this.isDirty(tab)) toast(`${rel} was deleted on disk`, 'warn'); return; }
    let f;
    try { f = await api.read(rel); } catch { return; }
    if (f.text === model.__diskText) return;
    const dirty = model.getAlternativeVersionId() !== model.__savedVersion;
    if (dirty) { toast(`${basename(rel)} changed on disk; you have unsaved changes (saving will overwrite).`, 'warn', 6000); model.__diskText = f.text; return; }
    model.pushEditOperations([], [{ range: model.getFullModelRange(), text: f.text }], () => null);
    model.__diskText = f.text;
    model.__savedVersion = model.getAlternativeVersionId();
    this.renderTabs();
  }

  // ------------------------------------------------------------ history
  // Back / Forward go through the places you jumped from: another file (open, Go to
  // Declaration, a usage, a link), and within a file a move of more than JUMP lines (a click
  // further down, ⌘↓, a search) or leaving a line you edited. Small moves (arrow keys, typing)
  // are not remembered.
  static JUMP = 10;
  remember(loc) {
    if (!loc) return;
    const top = this.back[this.back.length - 1];
    if (top && top.uri.toString() === loc.uri.toString() && top.line === loc.line) return;
    this.back.push(loc);
    if (this.back.length > 100) this.back.shift();
    this.fwd = [];
    this.emit('navigate', this.active);
  }
  /** The cursor moved: a jump within the file is remembered (where it was). */
  trackCursor(pos) {
    const tab = this.active;
    if (!tab || this.navigating || this.editing || tab.kind === 'diff') { if (tab && pos) this.here = { uri: tab.uri, line: pos.lineNumber, col: pos.column }; return; }
    const here = this.here;
    const now = { uri: tab.uri, line: pos.lineNumber, col: pos.column };
    this.here = now;
    if (!here || here.uri.toString() !== now.uri.toString()) return; // another file: open() remembers it
    const edited = this.editedAt && this.editedAt.uri.toString() === now.uri.toString() && this.editedAt.line !== now.line;
    if (Math.abs(now.line - here.line) > Editors.JUMP || edited) {
      this.remember(edited ? this.editedAt : here);
      this.editedAt = null;
    }
  }
  /** A location's place without it counting as a jump. */
  quietly(fn) {
    this.navigating = true;
    try { return fn(); } finally { this.navigating = false; const p = this.editor.getPosition(); if (p && this.active) this.here = { uri: this.active.uri, line: p.lineNumber, col: p.column }; }
  }
  async goBack() {
    const cur = this.currentLocation();
    let loc = this.back.pop();
    // the place you are at already (it was remembered as you left it, then came back)
    while (loc && cur && loc.uri.toString() === cur.uri.toString() && loc.line === cur.line) loc = this.back.pop();
    if (!loc) { this.emit('navigate', this.active); return; }
    if (cur) this.fwd.push(cur);
    this.editedAt = null;
    await this.open(loc.uri, { line: loc.line, col: loc.col, noHistory: true });
  }
  async goForward() {
    const loc = this.fwd.pop();
    if (!loc) return;
    const cur = this.currentLocation();
    if (cur) this.back.push(cur);
    this.editedAt = null;
    await this.open(loc.uri, { line: loc.line, col: loc.col, noHistory: true });
  }

  addRecent(rel) {
    this.recent = [rel, ...this.recent.filter((r) => r !== rel)].slice(0, 40);
    localSet('recent', this.recent);
  }

  nextTab(delta) {
    if (!this.tabs.length) return;
    const i = this.tabs.indexOf(this.shown || this.active);
    this.select(this.tabs[(i + delta + this.tabs.length) % this.tabs.length]);
  }

  // ------------------------------------------------------------ rendering
  renderTabs() {
    const el = this.tabsEl;
    el.innerHTML = '';
    const names = new Map();
    for (const t of this.tabs) names.set(t.title, (names.get(t.title) || 0) + 1);
    for (const t of this.tabs) {
      const dup = names.get(t.title) > 1;
      const diff = t.kind === 'diff';
      const tabEl = h('div', {
        class: `tab${t === (this.shown || this.active) ? ' active' : ''}${this.isDirty(t) ? ' dirty' : ''}${t.readOnly && !diff ? ' readonly' : ''}${diff ? ' diff-tab' : ''}`,
        title: diff ? t.tooltip || t.title : t.rel || t.uri.path,
        draggable: 'true',
        onmousedown: (e) => { if (e.button === 1) { e.preventDefault(); this.close(t); } },
        onclick: () => this.select(t),
        oncontextmenu: (e) => {
          e.preventDefault();
          contextMenu(e.clientX, e.clientY, [
            { label: 'Close', key: '⌥W', run: () => this.close(t) },
            { label: 'Close Other Tabs', run: () => this.closeOthers(t) },
            { label: 'Close All Tabs', run: () => this.closeAll() },
            diff && t.reuse && { label: 'Keep This Diff (the next one opens in a new tab)', run: () => { t.reuse = false; t.tooltip = (t.tooltip || t.title) + ' (kept)'; this.renderTabs(); } },
            '-',
            t.rel !== null && { label: 'Select in Project View', key: '⌥F1', run: () => this.ide.tree.reveal(t.rel, { focus: true }) },
            t.rel !== null && { label: 'Copy Path', run: () => navigator.clipboard.writeText(this.root + '/' + t.rel) },
            t.rel !== null && { label: 'Copy Relative Path', run: () => navigator.clipboard.writeText(t.rel) },
          ]);
        },
        ondragstart: (e) => { e.dataTransfer.setData('text/x-tab', String(this.tabs.indexOf(t))); },
        ondragover: (e) => { e.preventDefault(); tabEl.classList.add('drag-over'); },
        ondragleave: () => tabEl.classList.remove('drag-over'),
        ondrop: (e) => {
          e.preventDefault();
          const from = Number(e.dataTransfer.getData('text/x-tab'));
          const to = this.tabs.indexOf(t);
          if (Number.isNaN(from) || from === to) return;
          const [moved] = this.tabs.splice(from, 1);
          this.tabs.splice(to, 0, moved);
          this.renderTabs();
        },
      },
      diff ? h('span', { class: 'ico diff-ico' }, '⇆') : h('span', { class: 'ico ' + fileIconClass(t.title) }),
      h('span', { class: 'tlabel' }, t.title),
      dup && t.rel ? h('span', { class: 'tdir' }, basename(dirname(t.rel))) : null,
      h('span', { class: 'close', title: 'Close', onclick: (e) => { e.stopPropagation(); this.close(t); } }));
      el.append(tabEl);
      if (t === (this.shown || this.active)) setTimeout(() => tabEl.scrollIntoView({ block: 'nearest', inline: 'nearest' }));
    }
    this.emit('tabs');
  }
}
