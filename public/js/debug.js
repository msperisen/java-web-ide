// The debugger's side in the page (server/debug.js, debugger/IdeDebugger.java).
//
// Breakpoints: a click in the editor's gutter (or ⌘F8) sets or removes one; they move with the
// lines when you edit, are kept by the server for every debug session, and show grey while a
// session has not placed them yet (their class did not load, or the line has no code).
// When the program stops, the Debug window (bottom) shows the threads, the stack of the thread
// that stopped, the variables of the frame you select (objects, arrays, collections and maps
// unfold), and watches (names, .fields and [index]); the editor shows the line, and a value when
// the mouse rests on a name. F9 resumes, F8 steps over, F7 steps into, ⇧F8 steps out.

import { api } from './api.js';
import { h, toast, localGet, localSet, splitter, debounce } from './util.js';
import { exprAt } from './debug-expr.js';

const STOPPED_LABEL = { breakpoint: 'at a breakpoint', step: 'after a step', pause: 'paused' };

export class Debugger {
  constructor(ide) {
    this.ide = ide;
    this.view = document.getElementById('bview-debug');
    this.bps = new Map(); // rel -> Set(line)
    this.verified = new Map(); // rel -> Set(line), while a session runs
    this.decos = new Map(); // model uri -> decoration ids (breakpoints)
    this.sessions = new Map(); // id -> meta
    this.cur = null; // the session shown
    this.frames = [];
    this.threads = [];
    this.frame = 0;
    this.vars = null; // [node]
    this.open = new Set(); // unfolded variables, by path
    this.watchVals = new Map(); // expr -> node | {error}
    this.currentLine = null; // {uri, ids}
    this.saveBps = new Map(); // rel -> debounced save
    ide.socket.on('debug', ({ ev }) => this.onEvent(ev));
    this.registerEditor();
    this.draw();
  }
  get watches() { return localGet('debug.watches:' + this.ide.project.root, []); }
  set watches(w) { localSet('debug.watches:' + this.ide.project.root, w); }
  get session() { return this.sessions.get(this.cur) || null; }
  get isStopped() { return this.session?.status === 'stopped'; }

  /** The server's breakpoints and sessions (a page that comes later, or after a reconnect). */
  loadState(s) {
    if (!s) return;
    this.bps = new Map(Object.entries(s.breakpoints || {}).map(([k, v]) => [k, new Set(v)]));
    // a server that started again has none: the ones this browser kept go back to it
    const kept = localGet('debug.breakpoints:' + this.ide.project.root, {});
    if (!this.bps.size && Object.keys(kept).length) {
      for (const [rel, lines] of Object.entries(kept)) { this.bps.set(rel, new Set(lines)); this.save(rel); }
    }
    this.sessions = new Map((s.sessions || []).map((x) => [x.id, x]));
    if (!this.sessions.has(this.cur)) this.cur = [...this.sessions.keys()].at(-1) || null;
    for (const m of monaco.editor.getModels()) this.decorate(m);
    if (this.isStopped) this.afterStop(); else this.draw();
  }

  // ------------------------------------------------------------------ events
  onEvent(ev) {
    switch (ev.kind) {
      case 'session': {
        const m = ev.meta;
        if (m.status === 'ended') {
          this.sessions.delete(m.id);
          if (m.error) toast(m.error, 'error', 10000);
          if (this.cur === m.id) { this.cur = [...this.sessions.keys()].at(-1) || null; this.clearStop(); }
          if (!this.sessions.size) { this.verified.clear(); this.redecorate(); }
        } else {
          const isNew = !this.sessions.has(m.id);
          this.sessions.set(m.id, m);
          if (isNew) { this.cur = m.id; this.ide.bottom.show('debug'); }
        }
        this.draw();
        break;
      }
      case 'breakpoints': {
        this.verified.set(ev.path, new Set(ev.verified));
        const m = monaco.editor.getModel(this.ide.editors.uriFor(ev.path));
        if (m) this.decorate(m);
        break;
      }
      case 'stopped': {
        const s = this.sessions.get(ev.session);
        if (s) { s.status = 'stopped'; s.stoppedAt = ev; }
        // another session's stop takes over the window, but not from one of several pods that is
        // being looked at: the list of sessions says that this one stopped
        if (s?.remote && ev.session !== this.cur && this.isStopped) { this.draw(); break; }
        this.cur = ev.session;
        this.afterStop();
        break;
      }
      case 'continued': {
        const s = this.sessions.get(ev.session);
        if (s) { s.status = 'running'; s.stoppedAt = null; }
        if (ev.session === this.cur) this.clearStop();
        break;
      }
    }
  }
  async afterStop() {
    const s = this.session;
    if (!s?.stoppedAt) return;
    const at = s.stoppedAt;
    this.frame = 0;
    try {
      const [st, th] = await Promise.all([this.cmd('stack', { threadId: s.stoppedAt.threadId }), this.cmd('threads')]);
      if (!this.shows(at)) return; // it went on meanwhile, or another session is shown
      this.frames = st.frames;
      this.threads = th.threads;
    } catch (e) { if (!this.shows(at)) return; this.frames = []; toast(e.message, 'error'); }
    this.ide.bottom.show('debug');
    window.focus();
    await this.selectFrame(0, { reveal: true });
  }
  /** Whether a stop is still the one shown (answers come later than the next stop, or session). */
  shows(at) { return !!at && this.session?.stoppedAt === at; }
  clearStop() {
    this.frames = [];
    this.threads = [];
    this.vars = null;
    this.watchVals.clear();
    this.showLine(null);
    this.draw();
  }
  async selectFrame(i, { reveal = true } = {}) {
    this.frame = i;
    const f = this.frames[i];
    this.vars = null;
    this.draw();
    if (!f) return;
    const at = this.session?.stoppedAt;
    if (reveal) {
      if (f.path && f.line > 0) { await this.ide.editors.open(f.path, { line: f.line, noHistory: false }); if (!this.shows(at)) return; this.showLine(f.path, f.line); }
      else { this.showLine(null); }
    }
    try {
      const sc = await this.cmd('scopes', { threadId: at.threadId, frame: i });
      const vars = this.shows(at) ? await this.children(sc.ref, '') : null;
      if (!this.shows(at) || this.frame !== i) return;
      this.vars = vars;
    } catch (e) { if (!this.shows(at)) return; this.vars = [{ name: '', value: e.message, type: '' }]; }
    await this.evalWatches();
    this.draw();
  }
  /** Variables under a ref, the unfolded ones loaded again (refs are new after every stop). */
  async children(ref, path) {
    const r = await this.cmd('variables', { ref });
    // Spock's own bookkeeping ($spock_valueRecorder, …) is not the test's
    const out = r.variables.filter((v) => !v.name.startsWith('$spock_')).map((v) => ({ ...v, path: path + '/' + v.name }));
    await Promise.all(out.filter((v) => v.ref && this.open.has(v.path)).map(async (v) => { try { v.children = await this.children(v.ref, v.path); } catch { v.children = []; } }));
    return out;
  }
  async evalWatches() {
    this.watchVals.clear();
    const s = this.session;
    if (!s?.stoppedAt) return;
    await Promise.all(this.watches.map(async (w) => {
      try { const v = await this.cmd('evaluate', { threadId: s.stoppedAt.threadId, frame: this.frame, expr: w }); if (v.error) { this.watchVals.set(w, v); return; } v.path = '#' + w; if (v.ref && this.open.has(v.path)) v.children = await this.children(v.ref, v.path); this.watchVals.set(w, v); } catch (e) { this.watchVals.set(w, { error: e.message.replace(/^\w+Exception: /, '') }); }
    }));
  }
  cmd(cmd, args = {}) { return api.post('/api/debug/' + cmd, { session: this.cur, args }); }

  // ------------------------------------------------------------------ actions
  async go(cmd) {
    const s = this.session;
    if (!s) return toast('Nothing is being debugged');
    if (cmd !== 'pause' && s.status !== 'stopped') return;
    try { await this.cmd(cmd, cmd === 'pause' ? {} : { threadId: s.stoppedAt.threadId }); } catch (e) { toast(e.message, 'error'); }
  }
  resume() { return this.go('continue'); }
  stepOver() { return this.go('next'); }
  stepInto() { return this.go('stepIn'); }
  stepOut() { return this.go('stepOut'); }
  pause() { return this.go('pause'); }
  /** Stop: the program ends (an application's run stops; a test JVM is terminated). */
  async stopSession() {
    const s = this.session;
    if (!s) return;
    if (s.remote) return this.detach([s]);
    const run = this.ide.runs?.runs.get(s.id);
    if (run && run.status === 'running') return this.ide.runs.stop(s.id);
    if (s.id.startsWith('test-')) return this.ide.build.stop();
    try { await api.post('/api/debug/stop', { session: s.id, terminate: true }); } catch (e) { toast(e.message, 'error'); }
  }

  /** Leaves programs that run elsewhere: they go on. */
  async detach(list) {
    for (const s of list) try { await api.post('/api/debug/stop', { session: s.id }); } catch (e) { toast(e.message, 'error'); }
  }

  // ------------------------------------------------------------------ breakpoints in the editor
  registerEditor() {
    const ed = this.ide.editors.editor;
    // breakpoints sit in the narrow strip between the line numbers and the code (no glyph margin:
    // it would make the gutter much wider); the folding arrows there keep their own clicks
    ed.updateOptions({ glyphMargin: false, lineDecorationsWidth: 14 });
    ed.onMouseDown((e) => {
      const T = monaco.editor.MouseTargetType;
      if (e.target.type !== T.GUTTER_LINE_DECORATIONS && e.target.type !== T.GUTTER_GLYPH_MARGIN) return;
      if (e.target.element?.closest?.('.codicon, .cldr.codicon, [class*="folding"]')) return;
      const m = ed.getModel();
      const rel = m && this.ide.editors.relOf(m.uri);
      if (rel && /\.(java|groovy|kt)$/.test(rel)) this.toggle(rel, e.target.position.lineNumber);
    });
    monaco.editor.onDidCreateModel((m) => {
      this.decorate(m);
      m.onDidChangeContent(() => this.followEdits(m));
    });
    for (const m of monaco.editor.getModels()) { this.decorate(m); m.onDidChangeContent(() => this.followEdits(m)); }
    ed.onDidChangeModel(() => this.reshowLine());
    // a value when the mouse rests on a name, while stopped
    const hover = {
      provideHover: async (model, pos) => {
        const s = this.session;
        const f = this.frames[this.frame];
        if (!s?.stoppedAt || !f || this.ide.editors.relOf(model.uri) !== f.path) return null;
        const expr = exprAt(model.getLineContent(pos.lineNumber), pos.column);
        if (!expr) return null;
        try {
          const v = await this.cmd('evaluate', { threadId: s.stoppedAt.threadId, frame: this.frame, expr: expr.text });
          if (v.error) return null;
          return { range: new monaco.Range(pos.lineNumber, expr.start, pos.lineNumber, expr.end), contents: [{ value: '```\n' + `${expr.text} = ${v.value}` + (v.type ? `\n(${v.type})` : '') + '\n```' }] };
        } catch { return null; }
      },
    };
    for (const lang of ['java', 'groovy']) monaco.languages.registerHoverProvider(lang, hover);
  }
  toggle(rel, line) {
    const set = this.bps.get(rel) || new Set();
    if (set.has(line)) set.delete(line); else set.add(line);
    this.bps.set(rel, set);
    const m = monaco.editor.getModel(this.ide.editors.uriFor(rel));
    if (m) this.decorate(m);
    this.save(rel);
    this.draw();
  }
  toggleAtCursor() {
    const ed = this.ide.editors.editor;
    const m = ed.getModel();
    const rel = m && this.ide.editors.relOf(m.uri);
    if (!rel) return toast('Not a file of this project');
    this.toggle(rel, ed.getPosition().lineNumber);
  }
  save(rel) {
    if (!this.saveBps.has(rel)) this.saveBps.set(rel, debounce(() => api.post('/api/debug/breakpoints', { path: rel, lines: [...(this.bps.get(rel) || [])] }).catch((e) => toast(e.message, 'error')), 300));
    this.saveBps.get(rel)();
    localSet('debug.breakpoints:' + this.ide.project.root, Object.fromEntries([...this.bps].filter(([, v]) => v.size).map(([k, v]) => [k, [...v]])));
  }
  decorate(m) {
    const rel = this.ide.editors.relOf(m.uri);
    if (rel == null) return;
    const lines = [...(this.bps.get(rel) || [])];
    const ok = this.verified.get(rel);
    const live = this.sessions.size > 0;
    const decos = lines.filter((l) => l <= m.getLineCount()).map((l) => ({
      range: new monaco.Range(l, 1, l, 1),
      options: { linesDecorationsClassName: 'dbg-bp' + (live && !ok?.has(l) ? ' unverified' : ''), glyphMarginHoverMessage: { value: live && !ok?.has(l) ? 'Breakpoint (not placed yet: its class has not loaded, or no code on this line)' : 'Breakpoint (click to remove)' }, stickiness: monaco.editor.TrackedRangeStickiness.NeverGrowsWhenTypingAtEdges, className: 'dbg-bp-line' },
    }));
    this.decos.set(m.uri.toString(), m.deltaDecorations(this.decos.get(m.uri.toString()) || [], decos));
  }
  redecorate() { for (const m of monaco.editor.getModels()) this.decorate(m); }
  /** Edits move the lines: the breakpoints go with them. */
  followEdits(m) {
    const rel = this.ide.editors.relOf(m.uri);
    const ids = this.decos.get(m.uri.toString());
    if (rel == null || !ids?.length) return;
    const lines = new Set(ids.map((id) => m.getDecorationRange(id)?.startLineNumber).filter(Boolean));
    const old = this.bps.get(rel) || new Set();
    if (lines.size === old.size && [...lines].every((l) => old.has(l))) return;
    this.bps.set(rel, lines);
    this.save(rel);
  }
  /** The line the program stopped at, in the editor. */
  showLine(rel, line) {
    const prev = this.currentLine;
    if (prev) { const m = monaco.editor.getModel(prev.uri); if (m) m.deltaDecorations(prev.ids, []); }
    this.currentLine = null;
    if (!rel) return;
    const uri = this.ide.editors.uriFor(rel);
    const m = monaco.editor.getModel(uri);
    if (!m) return;
    const ids = m.deltaDecorations([], [{ range: new monaco.Range(line, 1, line, 1), options: { isWholeLine: true, className: 'dbg-current-line', linesDecorationsClassName: 'dbg-arrow', stickiness: monaco.editor.TrackedRangeStickiness.NeverGrowsWhenTypingAtEdges } }]);
    this.currentLine = { uri, ids, rel, line };
  }
  reshowLine() {
    const c = this.currentLine;
    if (c && !monaco.editor.getModel(c.uri)?.getDecorationRange(c.ids[0])) this.showLine(c.rel, c.line);
  }
  // ------------------------------------------------------------------ the window
  draw() {
    this.ide.runs?.drawBar(); // its ■ detaches, too
    const v = this.view;
    if (!v) return;
    const k = (this.skel ||= this.skeleton());
    if (!v.contains(k.root)) v.replaceChildren(k.root);
    const s = this.session;
    const stopped = s?.status === 'stopped';
    const btn = (label, title, run, enabled) => h('button', { class: 'mvn-btn dbg-btn', title, disabled: !enabled, onclick: run }, label);
    const where = stopped && s.stoppedAt?.location ? `${s.stoppedAt.location.sourceName || s.stoppedAt.location.className}:${s.stoppedAt.location.line}` : '';
    const remotes = [...this.sessions.values()].filter((x) => x.remote);
    k.head.replaceChildren(...[
      this.sessions.size > 1
        ? h('select', { class: 'run-config', onchange: (e) => { this.cur = e.target.value; this.clearStop(); if (this.isStopped) this.afterStop(); } }, ...[...this.sessions.values()].map((x) => h('option', { value: x.id, selected: x.id === this.cur }, x.label + (x.status === 'stopped' && x.id !== this.cur ? ' (stopped)' : ''))))
        : h('b', {}, s ? s.label : 'Debug'),
      h('span', { class: 'muted' }, !s ? ' nothing is being debugged' : s.status === 'attaching' ? (s.remote ? ' attaching…' : ' waiting for the program…') : stopped ? ` stopped ${STOPPED_LABEL[s.stoppedAt?.reason] || ''} · ${s.stoppedAt?.threadName || ''}${where ? ' · ' + where : ''}` : ' running'),
      s?.remote ? h('span', { class: 'dbg-where' + (s.remote.context ? ' cluster' : ''), title: s.remote.context ? 'A shared cluster: requests of others stop at your breakpoints too' : 'A program the IDE did not start' }, s.remote.context ? `${s.remote.context} · ${s.remote.where}` : s.remote.where) : null,
      h('span', { class: 'spacer' }),
      btn('▶', 'Resume (F9)', () => this.resume(), stopped),
      btn('⏸', s?.suspend === 'thread' ? 'Pause: not here, it would stop the whole program' : 'Pause', () => this.pause(), s && s.status === 'running' && s.suspend !== 'thread'),
      btn('↷', 'Step Over (F8)', () => this.stepOver(), stopped),
      btn('↓', 'Step Into (F7)', () => this.stepInto(), stopped),
      btn('↑', 'Step Out (⇧F8)', () => this.stepOut(), stopped),
      btn('■', s?.remote ? 'Detach: the program goes on' : 'Stop the program', () => this.stopSession(), !!s),
      remotes.length > 1 ? h('button', { class: 'mvn-btn', title: 'Leave all programs the debugger is attached to: they go on', onclick: () => this.detach(remotes) }, 'Detach All') : null,
      h('button', { class: 'mvn-btn', title: 'The program’s output', disabled: !s || !!s.remote, onclick: () => this.ide.bottom.show(s?.id.startsWith('test-') ? 'maven' : 'run') }, 'Output')].filter(Boolean));
    // frames
    k.frames.replaceChildren(...[
      stopped && this.threads.length > 1 ? h('select', { class: 'dbg-thread', title: 'Thread', onchange: (e) => this.showThread(Number(e.target.value)) },
        ...this.threads.filter((t) => t.group !== 'system').map((t) => h('option', { value: t.id, selected: t.id === s.stoppedAt.threadId }, t.name + (t.status === 'running' ? '' : ` (${t.status})`)))) : null,
      ...(stopped ? this.frames.map((f, i) => h('div', { class: 'tree-row dbg-frame' + (i === this.frame ? ' selected' : '') + (f.path ? ' mine' : ''), title: f.className, onclick: () => this.selectFrame(i) },
        h('span', { class: 'label' }, `${simple(f.className).replace(/\$\$Lambda.*$/, '$$Lambda')}.${f.method}`), h('span', { class: 'hint' }, f.line > 0 ? `${f.sourceName || ''}:${f.line}` : '')))
        : [h('div', { class: 'mvn-note muted' }, s ? (s.status === 'attaching' ? (s.remote ? 'Attaching…' : 'Waiting for the program to start…') : 'Running. It stops at a breakpoint (click just right of the line numbers).') : 'Debug an application (🐞 in the toolbar, Debug above a main) or a test (Debug above it).')])].filter(Boolean));
    // variables
    k.vars.replaceChildren(...(stopped ? (this.vars ? this.vars.map((n) => this.varNode(n, 0)) : [h('div', { class: 'mvn-note muted' }, 'Loading…')]) : []));
    // watches
    const add = h('input', { class: 'dbg-watch-add', placeholder: '+ watch: name, a.field, list[0]…', spellcheck: 'false', onkeydown: async (e) => {
      if (e.key !== 'Enter' || !e.target.value.trim()) return;
      this.watches = [...this.watches, e.target.value.trim()];
      e.target.value = '';
      await this.evalWatches();
      this.draw();
      this.skel.watches.querySelector('.dbg-watch-add')?.focus();
    } });
    k.watches.replaceChildren(add, ...this.watches.map((w) => {
      const v = this.watchVals.get(w);
      const rm = h('button', { class: 'mvn-btn small dbg-rm', title: 'Remove the watch', onclick: async () => { this.watches = this.watches.filter((x) => x !== w); this.draw(); } }, '✕');
      if (!v) return h('div', { class: 'tree-row dbg-var' }, h('span', { class: 'dbg-name' }, w), h('span', { class: 'muted' }, stopped ? ' …' : ''), h('span', { class: 'spacer' }), rm);
      if (v.error) return h('div', { class: 'tree-row dbg-var' }, h('span', { class: 'dbg-name' }, w), h('span', { class: 'dbg-err' }, ' ' + v.error), h('span', { class: 'spacer' }), rm);
      return this.varNode({ ...v, name: w }, 0, rm);
    }));
  }
  skeleton() {
    const head = h('div', { class: 'mvn-head' });
    const pane = (title, cls) => { const body = h('div', { class: 'dbg-pane-body ' + cls }); return [h('div', { class: 'dbg-pane' }, h('div', { class: 'dbg-pane-title' }, title), body), body]; };
    const [fp, frames] = pane('Frames', 'dbg-frames');
    const [vp, vars] = pane('Variables', 'dbg-vars');
    const [wp, watches] = pane('Watches', 'dbg-watches');
    const s1 = h('div', { class: 'mvn-split' });
    const s2 = h('div', { class: 'mvn-split' });
    const body = h('div', { class: 'mvn-body dbg-body' }, fp, s1, vp, s2, wp);
    splitter(s1, fp, { axis: 'x', min: 160, max: 900, key: 'dbgFramesWidth' });
    splitter(s2, wp, { axis: 'x', min: 160, max: 900, invert: true, key: 'dbgWatchesWidth' });
    return { root: h('div', { class: 'mvn dbg' }, head, body), head, frames, vars, watches };
  }
  varNode(n, depth, extra = null) {
    const open = n.ref && this.open.has(n.path);
    const row = h('div', { class: 'tree-row dbg-var', style: { paddingLeft: `${6 + depth * 14}px` }, title: n.type || '',
      onclick: n.ref ? () => this.toggleVar(n) : null },
      h('span', { class: 'twisty' + (n.ref ? (open ? ' open' : '') : ' none') }, n.ref ? (open ? '▾' : '▸') : ''),
      h('span', { class: 'dbg-name' }, n.name), n.name && n.value !== '' ? h('span', { class: 'muted' }, ' = ') : null,
      h('span', { class: 'dbg-val' + (/^"/.test(n.value) ? ' str' : /^-?\d/.test(n.value) ? ' num' : n.value === 'null' ? ' nul' : '') }, n.value),
      extra ? h('span', { class: 'spacer' }) : null, extra);
    if (!open || !n.children) return row;
    return h('div', {}, row, ...n.children.map((c) => this.varNode(c, depth + 1)));
  }
  async toggleVar(n) {
    if (this.open.has(n.path)) { this.open.delete(n.path); this.draw(); return; }
    this.open.add(n.path);
    if (!n.children) { try { n.children = await this.children(n.ref, n.path); } catch (e) { n.children = [{ name: '', value: e.message, type: '' }]; } }
    this.draw();
  }
  async showThread(threadId) {
    const s = this.session;
    if (!s?.stoppedAt) return;
    try {
      s.stoppedAt = { ...s.stoppedAt, threadId, threadName: this.threads.find((t) => t.id === threadId)?.name };
      const at = s.stoppedAt;
      const { frames } = await this.cmd('stack', { threadId });
      if (!this.shows(at)) return;
      this.frames = frames;
    } catch (e) { this.frames = []; toast(e.message, 'error'); }
    this.selectFrame(0);
  }
}

const simple = (c) => String(c).split('.').pop();
