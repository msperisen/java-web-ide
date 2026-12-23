// Running the project's applications (server/run.js): run configurations (a class with `main` or
// a Spring Boot application, its module, program arguments, JVM options, environment, Spring
// profiles), kept per project in this browser. The Run window (bottom) lists the runs – several
// can run at once – with their output; ▶ Run and Debug above every `main` and every
// @SpringBootApplication class start one (a configuration is made for it the first time).
// A configuration may also be a program that runs elsewhere, to attach to (remote.js).

import { api } from './api.js';
import { h, toast, localGet, localSet, splitter, contextMenu } from './util.js';
import { logFind } from './log-find.js';
import { isRemote, newRemote, remoteProblem, attachTo, addMenu, RemoteForm } from './remote.js';

const ICON = { running: '●', exited: '✓', failed: '✗', stopped: '■' };

/** Where in a file the ▶ Run goes: the `main` method's line, else the class (Spring Boot), else null. */
export function mainAt(text) {
  const lines = text.split('\n');
  const main = lines.findIndex((l) => /\bstatic\s+(?:public\s+)?(?:void\s+|def\s+)?main\s*\(/.test(l));
  if (main >= 0) return main + 1;
  const spring = lines.findIndex((l) => /@SpringBootApplication\b/.test(l));
  if (spring < 0) return null;
  const cls = lines.findIndex((l, i) => i >= spring && /\bclass\s+\w+/.test(l));
  return (cls >= 0 ? cls : spring) + 1;
}

export class Runs {
  constructor(ide) {
    this.ide = ide;
    this.view = document.getElementById('bview-run');
    this.runs = new Map(); // id -> meta
    this.out = new Map(); // id -> {lines, firstLine}
    this.sel = null;
    this.mains = null;
    this.lensChanged = new monaco.Emitter();
    ide.socket.on('run', ({ ev }) => this.onEvent(ev));
    ide.socket.on('open', () => this.load());
    this.registerEditor();
  }
  get key() { return this.ide.project.root; }
  get configs() { return localGet('run.configs:' + this.key, []); }
  set configs(list) { localSet('run.configs:' + this.key, list); }
  get selected() { const n = localGet('run.selected:' + this.key, null); return this.configs.find((c) => c.name === n) || this.configs[0] || null; }
  set selected(name) { localSet('run.selected:' + this.key, name); }

  async load() {
    try {
      const s = await api.get('/api/run');
      this.runs = new Map(s.runs.map((r) => [r.id, r]));
      this.out.clear();
      if (this.sel && !this.runs.has(this.sel)) this.sel = null;
      this.sel ||= s.runs.at(-1)?.id || null;
      this.ide.debugger?.loadState(s.debug);
      this.draw();
    } catch { /* an older server */ }
  }
  onEvent(ev) {
    if (ev.kind === 'start') {
      this.runs.set(ev.run.id, ev.run);
      this.out.set(ev.run.id, { lines: [], firstLine: 0 });
      this.sel = ev.run.id;
      this.draw();
    } else if (ev.kind === 'status' || ev.kind === 'end') {
      this.runs.set(ev.run.id, ev.run);
      this.draw();
    } else if (ev.kind === 'out') {
      const o = this.out.get(ev.id);
      if (o) { o.lines.push(...ev.lines); if (ev.id === this.sel) this.appendOut(ev.lines); }
    } else if (ev.kind === 'removed') {
      this.runs.delete(ev.id);
      this.out.delete(ev.id);
      if (this.sel === ev.id) this.sel = [...this.runs.keys()].at(-1) || null;
      this.draw();
    }
  }

  // ------------------------------------------------------------------ running
  async start(config, debug = false) {
    if (!config) return this.editConfigs();
    if (isRemote(config)) {
      const problem = remoteProblem(config);
      if (problem) { toast(`${config.name}: ${problem}`, 'error'); return this.editConfigs(config.name); }
      try { await attachTo(config); this.ide.bottom.show('debug'); } catch (e) { toast(e.message, 'error', 12000); }
      return;
    }
    try {
      await api.post('/api/run/start', { config, debug, options: this.ide.build.runOptions() });
      this.ide.bottom.show(debug ? 'debug' : 'run');
    } catch (e) { toast(e.message, 'error', 8000); }
  }
  runSelected(debug = false) { return this.start(this.selected, debug); }
  /** ▶ above a main: its configuration (made the first time). */
  async runFile(rel, debug = false) {
    const text = this.ide.editors.editor.getModel()?.getValue() || '';
    const pkg = /^\s*package\s+([\w.]+)/m.exec(text)?.[1];
    const simple = rel.split('/').pop().replace(/\.(java|groovy)$/, '');
    const mainClass = pkg ? `${pkg}.${simple}` : simple;
    let c = this.configs.find((x) => x.mainClass === mainClass);
    if (!c) {
      const mains = await this.loadMains();
      const m = mains.find((x) => x.className === mainClass);
      c = { name: this.uniqueName(simple), mainClass, module: m?.module || null, args: '', vmArgs: '', env: '', profiles: '' };
      this.configs = [...this.configs, c];
    }
    this.selected = c.name;
    return this.start(c, debug);
  }
  uniqueName(base) {
    const names = new Set(this.configs.map((c) => c.name));
    let n = base;
    for (let i = 2; names.has(n); i++) n = `${base} (${i})`;
    return n;
  }
  stop(id) { return api.post('/api/run/stop', { id }).catch((e) => toast(e.message, 'error')); }
  /** Stops the selected run, or the only one running. */
  stopCurrent() {
    const r = this.runs.get(this.sel);
    const running = [...this.runs.values()].filter((x) => x.status === 'running');
    const target = r?.status === 'running' ? r : running.length === 1 ? running[0] : null;
    if (target) return this.stop(target.id);
    toast(running.length ? 'Select the run to stop' : 'Nothing runs');
  }
  restart(r) { return this.start(r.config, r.debug); }
  async loadMains(force = false) {
    if (!this.mains || force) { try { this.mains = (await api.get('/api/run/mains')).mains; } catch { this.mains = []; } }
    return this.mains;
  }

  // ------------------------------------------------------------------ editor: ▶ Run / Debug
  registerEditor() {
    monaco.editor.registerCommand('ide.runMain', (_a, rel, debug) => this.runFile(rel, !!debug));
    const provider = {
      onDidChange: this.lensChanged.event,
      provideCodeLenses: (model) => {
        const rel = this.ide.editors.relOf(model.uri);
        if (!rel || !/(^|\/)src\/main\//.test(rel)) return { lenses: [], dispose() {} };
        const line = mainAt(model.getValue());
        if (!line) return { lenses: [], dispose() {} };
        const range = { startLineNumber: line, startColumn: 1, endLineNumber: line, endColumn: 1 };
        return { lenses: [
          { range, command: { id: 'ide.runMain', title: '$(play) Run', arguments: [rel, false] } },
          { range, command: { id: 'ide.runMain', title: '$(debug-alt) Debug', arguments: [rel, true] } },
        ], dispose() {} };
      },
      resolveCodeLens: (_m, l) => l,
    };
    for (const lang of ['java', 'groovy']) monaco.languages.registerCodeLensProvider(lang, provider);
  }

  // ------------------------------------------------------------------ the window
  draw() {
    this.drawBar();
    const v = this.view;
    if (!v) return;
    const k = (this.skel ||= this.skeleton());
    if (!v.contains(k.root)) v.replaceChildren(k.root);
    const running = [...this.runs.values()].filter((r) => r.status === 'running').length;
    k.head.replaceChildren(h('b', {}, 'Runs'), h('span', { class: 'muted' }, running ? `${running} running` : ''));
    const list = [...this.runs.values()].reverse();
    k.list.replaceChildren(...(list.length ? list.map((r) => this.runRow(r)) : [h('div', { class: 'mvn-empty muted' }, 'Nothing has run yet. ▶ Run above a main method or a Spring Boot application, or a configuration in the toolbar.')]));
    this.drawOutput();
  }
  /** The toolbar's part: the configuration, ▶, 🐞 and ■. */
  drawBar() {
    const bar = document.getElementById('runbar');
    if (!bar) return;
    const configs = this.configs;
    const cur = this.selected;
    if (!configs.length) return bar.replaceChildren(h('button', { class: 'tb-btn', title: 'Run configurations: applications, remote JVMs, Kubernetes pods', onclick: () => this.editConfigs() }, 'Add Configuration…'));
    const remote = isRemote(cur);
    const active = this.active();
    const options = (list) => list.map((c) => h('option', { value: c.name, selected: cur?.name === c.name }, c.name));
    const apps = configs.filter((c) => !isRemote(c)), others = configs.filter(isRemote);
    bar.replaceChildren(
      h('select', { title: 'Run configuration', onchange: (e) => { if (e.target.value === '\u0000edit') { this.drawBar(); return this.editConfigs(); } this.selected = e.target.value; this.drawBar(); } },
        ...(apps.length && others.length ? [h('optgroup', { label: 'Applications' }, ...options(apps)), h('optgroup', { label: 'Attach' }, ...options(others))] : options(configs)),
        h('option', { value: '\u0000edit' }, 'Edit Configurations…')),
      h('button', { class: 'tb-btn run-go', title: remote ? 'It runs elsewhere already: attach with 🐞' : `Run ${cur.name}`, disabled: remote, onclick: () => this.runSelected(false) }, '▶'),
      h('button', { class: 'tb-btn', title: remote ? `Attach the debugger to ${cur.name}` : `Debug ${cur.name}`, onclick: () => this.runSelected(true) }, '🐞'),
      h('button', { class: 'tb-btn run-stop', title: active.length ? active.map((a) => a.label).join('\n') : 'Nothing runs', disabled: !active.length, onclick: (e) => { if (active.length === 1) return active[0].run(); const r = e.currentTarget.getBoundingClientRect(); contextMenu(r.left, r.bottom + 2, active); } }, '■'));
  }
  /** What ■ can end: runs, and programs the debugger is attached to. */
  active() {
    const attached = [...(this.ide.debugger?.sessions.values() || [])].filter((s) => s.remote);
    return [
      ...[...this.runs.values()].filter((r) => r.status === 'running').map((r) => ({ label: `Stop ${r.name}`, run: () => this.stop(r.id) })),
      ...attached.map((s) => ({ label: `Detach from ${s.label}`, run: () => this.ide.debugger.detach([s]) })),
      attached.length > 1 && { label: 'Detach from all', run: () => this.ide.debugger.detach(attached) },
    ].filter(Boolean);
  }
  skeleton() {
    const head = h('div', { class: 'mvn-head' });
    const list = h('div', { class: 'run-list tree', tabindex: '0' });
    const split = h('div', { class: 'mvn-split' });
    const detail = h('div', { class: 'mvn-detail' });
    const body = h('div', { class: 'mvn-body' }, list, split, detail);
    splitter(split, list, { axis: 'x', min: 160, max: 900, key: 'runListWidth' });
    logFind(detail, body); // ⌘F in the output
    return { root: h('div', { class: 'mvn run' }, head, body), head, list, detail };
  }
  runRow(r) {
    const phase = r.status === 'running' ? (r.phase === 'build' ? 'building…' : r.debug ? 'debugging' : 'running') : r.status === 'exited' ? 'exited' : r.status === 'stopped' ? 'stopped' : `failed${r.code != null ? ` (${r.code})` : ''}`;
    const st = r.status === 'running' ? 'running' : r.status === 'exited' ? 'passed' : r.status === 'stopped' ? 'stopped' : 'failed';
    return h('div', { class: 'tree-row mvn-row run-row' + (r.id === this.sel ? ' selected' : ''), onclick: () => { this.sel = r.id; this.draw(); },
      oncontextmenu: (e) => { e.preventDefault(); this.sel = r.id; this.draw(); contextMenu(e.clientX, e.clientY, [
        r.status === 'running' && { label: '■ Stop', run: () => this.stop(r.id) },
        { label: r.status === 'running' ? '↻ Restart' : '▶ Run Again', run: () => this.restart(r) },
        r.status !== 'running' && { label: 'Remove', run: () => api.post('/api/run/remove', { id: r.id }).catch((er) => toast(er.message, 'error')) },
      ]); } },
      h('span', { class: `mvn-ico st-${st}` }, ICON[r.status] || '●'),
      h('span', { class: 'label' }, (r.debug ? '🐞 ' : '') + r.name),
      h('span', { class: 'hint' }, ' ' + phase),
      h('span', { class: 'spacer' }),
      r.status === 'running' ? h('button', { class: 'mvn-btn small', title: 'Stop', onclick: (e) => { e.stopPropagation(); this.stop(r.id); } }, '■') : null,
      h('button', { class: 'mvn-btn small', title: r.status === 'running' ? 'Restart' : 'Run again', onclick: (e) => { e.stopPropagation(); this.restart(r); } }, '↻'));
  }
  async drawOutput() {
    const d = this.skel?.detail;
    if (!d) return;
    const r = this.runs.get(this.sel);
    if (!r) { d.replaceChildren(h('div', { class: 'mvn-note muted' }, 'The output of the run you select shows here.')); this.shown = null; return; }
    if (this.shown === r.id && d.querySelector('pre')) return;
    let o = this.out.get(r.id);
    if (!o) {
      try { o = await api.get('/api/run/output?id=' + encodeURIComponent(r.id)); } catch { o = { lines: [] }; }
      if (!this.out.has(r.id)) this.out.set(r.id, o); else o = this.out.get(r.id);
      if (this.sel !== r.id) return;
    }
    this.shown = r.id;
    const pre = this.ide.build.pre(o.lines.join('\n'), 'mvn-out');
    d.replaceChildren(pre);
    pre.scrollTop = pre.scrollHeight;
  }
  appendOut(lines) {
    const pre = this.skel?.detail.querySelector('pre');
    if (!pre || this.shown !== this.sel) return this.drawOutput();
    const stick = pre.scrollTop + pre.clientHeight >= pre.scrollHeight - 30;
    this.ide.build.fill(pre, (pre.textContent ? '\n' : '') + lines.join('\n'));
    if (stick) pre.scrollTop = pre.scrollHeight;
  }

  // ------------------------------------------------------------------ configurations
  async editConfigs(focusName = null) {
    const d = this.ide.dialogs;
    let list = this.configs.map((c) => ({ ...c }));
    let cur = list.find((c) => c.name === (focusName || this.selected?.name)) || list[0] || null;
    const mains = await this.loadMains(true);
    const left = h('div', { class: 'runcfg-list' });
    const form = h('div', { class: 'runcfg-form' });
    const field = (label, key, attrs = {}, hint = '') => {
      const inp = h(attrs.textarea ? 'textarea' : 'input', { spellcheck: 'false', value: cur[key] || '', placeholder: attrs.placeholder || '', list: attrs.list || null, oninput: (e) => { cur[key] = e.target.value; if (key === 'name') drawList(); if (key === 'mainClass') { const m = mains.find((x) => x.className === e.target.value); if (m) { cur.module = m.module; form.querySelector('.runcfg-module').value = m.module || ''; } } } });
      if (attrs.textarea) inp.value = cur[key] || '';
      if (attrs.cls) inp.classList.add(attrs.cls);
      return h('label', { class: 'runcfg-field' }, h('span', {}, label), inp, hint ? h('small', { class: 'muted' }, hint) : null);
    };
    const runBtn = h('button', { class: 'secondary', onclick: () => { if (save() && cur) this.start(cur, false); } }, '▶ Run');
    const debugBtn = h('button', { class: 'secondary', onclick: () => { if (save() && cur) this.start(cur, true); } }, '🐞 Debug');
    const drawForm = () => {
      runBtn.hidden = isRemote(cur);
      debugBtn.textContent = isRemote(cur) ? '🐞 Attach' : '🐞 Debug';
      form.rem = null; // a remote form's late answers are not this one's
      if (isRemote(cur)) { new RemoteForm(form, cur, drawList); return; }
      if (!cur) { form.replaceChildren(h('div', { class: 'muted' }, mains.length ? 'Add a configuration with +.' : 'No main classes or Spring Boot applications found under src/main.')); return; }
      form.replaceChildren(
        field('Name', 'name'),
        field('Main class', 'mainClass', { list: 'runcfg-mains', placeholder: 'com.acme.App' }),
        h('datalist', { id: 'runcfg-mains' }, ...mains.map((m) => h('option', { value: m.className }, `${m.spring ? 'Spring Boot · ' : ''}${m.module || ''}`))),
        field('Module', 'module', { placeholder: 'its folder (from the main class)', cls: 'runcfg-module' }, 'Maven builds it with the modules it uses (-pl -am), then runs it there.'),
        field('Program arguments', 'args', { placeholder: '--server.port=8081 input.txt' }),
        field('JVM options', 'vmArgs', { placeholder: '-Xmx512m -Dfoo=bar' }),
        field('Environment', 'env', { placeholder: 'NAME=value OTHER="two words"' }),
        field('Spring profiles', 'profiles', { placeholder: 'dev,local' }, 'As -Dspring.profiles.active.'));
    };
    const drawList = () => {
      left.replaceChildren(
        h('div', { class: 'runcfg-tools' },
          h('button', { class: 'mvn-btn small', title: 'Add a configuration', onclick: (e) => addMenu(e, (kind) => { if (kind) { cur = newRemote(kind); cur.name = uniq(cur.name); list.push(cur); drawList(); drawForm(); return; } const m = mains.find((x) => !list.some((c) => c.mainClass === x.className)) || mains[0]; cur = { name: uniq(m ? m.simpleName : 'Application'), mainClass: m?.className || '', module: m?.module || null, args: '', vmArgs: '', env: '', profiles: '' }; list.push(cur); drawList(); drawForm(); }) }, '+ Add'),
          h('button', { class: 'mvn-btn small', title: 'Copy the configuration', disabled: !cur, onclick: () => { cur = { ...cur, name: uniq(cur.name) }; list.push(cur); drawList(); drawForm(); } }, '⧉'),
          h('button', { class: 'mvn-btn small', title: 'Remove the configuration', disabled: !cur, onclick: () => { list = list.filter((c) => c !== cur); cur = list[0] || null; drawList(); drawForm(); } }, '−')),
        ...list.map((c) => h('div', { class: 'row' + (c === cur ? ' selected' : ''), onclick: () => { cur = c; drawList(); drawForm(); } }, h('span', { class: 'label' }, c.name || '(no name)'), isRemote(c) ? h('span', { class: 'hint' }, c.kind === 'pod' ? ' pods' : ' remote') : null)));
    };
    const uniq = (base) => { const names = new Set(list.map((c) => c.name)); let n = base; for (let i = 2; names.has(n); i++) n = `${base} (${i})`; return n; };
    const save = () => {
      const names = new Set();
      for (const c of list) {
        if (!c.name || names.has(c.name)) { toast(`Two configurations are called “${c.name}”: names must differ`, 'error'); return false; }
        if (!isRemote(c) && !/^[\w$]+(\.[\w$]+)*$/.test(c.mainClass || '')) { toast(`${c.name}: which class runs? (e.g. com.acme.App)`, 'error'); return false; }
        names.add(c.name);
      }
      this.configs = list;
      if (cur) this.selected = cur.name;
      d.close();
      this.draw();
      return true;
    };
    drawList();
    drawForm();
    const dlg = h('div', { class: 'dialog runcfg', style: { width: 'min(860px, 94vw)' } },
      h('div', { class: 'dlg-head' }, h('span', { class: 'title' }, 'Run Configurations'), h('span', { class: 'spacer' })),
      h('div', { class: 'runcfg-body' }, left, form),
      h('div', { class: 'dlg-foot' }, h('span', { class: 'muted' }, 'Kept for this project in this browser.'), h('span', { class: 'spacer' }),
        h('button', { class: 'secondary', onclick: () => d.close() }, 'Cancel'),
        debugBtn, runBtn,
        h('button', { class: 'primary', onclick: save }, 'OK')));
    d.open(dlg);
    d.movable?.(dlg, 'runConfigDialog');
  }
}
